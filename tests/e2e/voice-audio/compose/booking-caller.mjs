import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateCorpus } from "../../../fixtures/voice-audio-e2e/validate.mjs";
import { inspectWav } from "../../../fixtures/voice-audio-e2e/wav.mjs";
import { digestBytes } from "../evidence/format.mjs";
import { canonical } from "../faults/isolated/provider-peer.mjs";
import { startListening } from "../provider/full-booking/caller.mjs";
import {
  nextTurn,
  policyForScenario,
} from "../provider/full-booking/policy.mjs";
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
  长: "長",
  钟: "鐘",
  远: "遠",
  离: "離",
  婴: "嬰",
  宝: "寶",
  辈: "輩",
  岁: "歲",
  妇: "婦",
  带: "帶",
  讫: "訖",
  览: "覽",
  铁: "鐵",
  运: "運",
  医: "醫",
  误: "誤",
  仅: "僅",
  总: "總",
  谁: "誰",
  别: "別",
  进: "進",
  过: "過",
  经: "經",
  开: "開",
  关: "關",
  赶: "趕",
  飞: "飛",
  实: "實",
  际: "際",
  县: "縣",
  万: "萬",
  谢: "謝",
  补: "補",
  处: "處",
  广: "廣",
  饭: "飯",
  学: "學",
  国: "國",
  动: "動",
  购: "購",
  贸: "貿",
  业: "業",
  芦: "蘆",
  庄: "莊",
  银: "銀",
  邮: "郵",
  诊: "診",
  戏: "戲",
  杂: "雜",
  讯: "訊",
  断: "斷",
  识: "識",
  讲: "講",
  选: "選",
  择: "擇",
  湾: "灣",
  邻: "鄰",
  转: "轉",
  围: "圍",
  变: "變",
  调: "調",
  删: "刪",
  销: "銷",
  废: "廢",
  写: "寫",
  记: "記",
  独: "獨",
  愿: "願",
  准: "準",
  备: "備",
  须: "須",
  于: "於",
  够: "夠",
  该: "該",
  应: "應",
  们: "們",
  并: "並",
  与: "與",
  双: "雙",
  设: "設",
  录: "錄",
  让: "讓",
  当: "當",
  划: "劃",
  师: "師",
  驾: "駕",
  驶: "駛",
  辆: "輛",
  见: "見",
  员: "員",
  临: "臨",
  暂: "暫",
  较: "較",
  续: "續",
  条: "條",
  办: "辦",
  适: "適",
  顺: "順",
  标: "標",
  闸: "閘",
  厦: "廈",
  图: "圖",
  专: "專",
  轿: "轎",
  队: "隊",
  礼: "禮",
  毕: "畢",
  画: "畫",
  协: "協",
  额: "額",
  项: "項",
  据: "據",
  携: "攜",
  辅: "輔",
  风: "風",
  亲: "親",
  户: "戶",
  节: "節",
  俩: "倆",
  团: "團",
  属: "屬",
};
function normalizeChars(text) {
  return text.normalize("NFKC").replace(/./gu, (c) => variants[c] ?? c);
}
function foldText(text) {
  return normalizeChars(text).replace(/[\s。，、！？：,.!?:()；;]/gu, "");
}
const QUESTION_NE_WH_RE = /(?:哪|什麼|甚麼|啥|幾|多少|怎麼|怎樣|何時|誰)/u;
function splitAfterQuestionNe(part) {
  const out = [];
  let start = 0;
  for (let i = 0; i < part.length; i++) {
    if (part[i] !== "呢") continue;
    const prefix = part.slice(start, i + 1);
    const rest = part.slice(i + 1);
    if (
      rest &&
      !NEWLINE_PARTICLE_ONLY_RE.test(rest) &&
      (QUESTION_NE_WH_RE.test(prefix) || NEWLINE_NEW_CLAUSE_START_RE.test(rest))
    ) {
      out.push(prefix);
      start = i + 1;
    }
  }
  const tail = part.slice(start);
  if (tail) out.push(tail);
  return out;
}
function splitAfterAckLe(part) {
  const out = [];
  let start = 0;
  for (let i = 0; i < part.length; i++) {
    if (part[i] !== "了") continue;
    const prefix = part.slice(start, i + 1);
    const rest = part.slice(i + 1);
    if (
      rest &&
      !NEWLINE_PARTICLE_ONLY_RE.test(rest) &&
      isAcknowledgedFieldClause(prefix)
    ) {
      out.push(prefix);
      start = i + 1;
    }
  }
  const tail = part.slice(start);
  if (tail) out.push(tail);
  return out;
}
const STATED_FIELD_SPLITTERS = [
  [
    /^(?:好的|了解|明白|收到)?(?:您|你)?(?:這邊|這趟|這次|本次)?(?:是|為|有|總共|一共|共|只有|僅有)*(?:1|一)(?:位|名|個?人)(?:乘客)?/u,
    /^(?:以上|以下|左右|(?:搭車|乘車|坐車|搭乘|出發|上車|下車)?(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確|嗎|呢|吧|喔|哦)$|(?:在|從|由|到|去|要到|要去)(?:示例|信義|松壽|南港|園區))/u,
  ],
  [
    /^(?:好的|了解|明白|收到)?(?:您|你)?(?:這邊|這趟|這次|本次)?(?:是)?(?:要|想|想要|打算|準備|需要)?(?:現在|馬上|立即|立刻|即時)(?:就|要|就要)?(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘)/u,
    /^(?:去|去到|到|往|前往|從|由|在|還是|或|(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確|嗎|呢|吧|喔|哦)$)/u,
  ],
  [
    /^(?:好的|了解|明白|收到)?(?:您|你)?(?:這邊|這趟|這次|本次)?(?:(?:的)?上車(?:地點|地址|位置|地方|點|處)(?:是|在|為|要在)?(?:示例市?)?(?:信義區)?(?:松壽路(?:(?:20|二十)號)?|信義區)|(?:是)?(?:要|想)?(?:從|由|在)(?:示例市?)?(?:信義區)?(?:松壽路(?:(?:20|二十)號)?|信義區)(?:上車|出發|搭車|乘車|坐車|搭乘))/u,
    /^(?:(?:20|二十)號|之|段|巷|弄|的?(?:斜?對面|對街|旁邊|一旁|隔壁|附近|周邊|周圍|一帶|轉角|交叉口|路口|前|後|左|右|外|裡|內|口)|上車|出發|搭車|乘車|坐車|搭乘|下車|抵達|到達|要去|去到|去|要到|到|往|前往|在|南港|園區街|示例|還是|或|和|與|跟|以及|我(?:們|這邊)?|這邊|司機|師傅|(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確|嗎|呢|吧|喔|哦)$)/u,
  ],
  [
    /^(?:好的|了解|明白|收到)?(?:您|你)?(?:這邊|這趟|這次|本次)?(?:(?:的)?(?:目的地|下車(?:地點|地址|位置|地方|點|處))(?:是|在|為|要在)?(?:示例市?)?(?:南港區?)?(?:(?:示例)?南港軟[體件]園區(?:(?:2|二)期)?|園區街(?:(?:3|三)號)?|南港區|南港)|(?:是)?(?:要|想)?(?:去|去到|到|前往)(?:示例市?)?(?:南港區?)?(?:(?:示例)?南港軟[體件]園區(?:(?:2|二)期)?|園區街(?:(?:3|三)號)?|南港區|南港)(?:下車)?)/u,
    /^(?:(?:2|二|1|一|3|三)期|(?:3|三)號|之|段|巷|弄|軟[體件]園區|園區|公園|車站|站|的?(?:斜?對面|對街|旁邊|一旁|隔壁|附近|周邊|周圍|一帶|轉角|交叉口|路口|前|後|左|右|外|裡|內|口)|下車|上車|出發|搭車|乘車|坐車|搭乘|抵達|到達|等|讓|松壽路|信義區|示例|還是|或|和|與|跟|以及|我(?:們|這邊)?|這邊|司機|師傅|大概|大約|預計|預估|會是|是幾|幾點|幾時|要多久|要幾|(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確|嗎|呢|吧|喔|哦)$)/u,
  ],
];
function splitAfterStatedField(part) {
  if (/^(?:請問|想請問|再請問|麻煩)/u.test(part)) return [part];
  for (const [prefixRe, excludeRestRe] of STATED_FIELD_SPLITTERS) {
    const m = prefixRe.exec(part);
    if (!m) continue;
    const rest = part.slice(m[0].length);
    if (rest && !excludeRestRe.test(rest)) return [m[0], rest];
  }
  return [part];
}
function splitClauses(text) {
  return normalizeChars(text)
    .split(/[。，、！？,.!?;；]+/u)
    .flatMap((segment) => {
      const lines = segment
        .split(/[\r\n]+/u)
        .map((line) => line.replace(/[\s：:()]/gu, ""))
        .filter(Boolean);
      const merged = [];
      for (const line of lines) {
        if (!merged.length) {
          merged.push(line);
          continue;
        }
        const prev = merged[merged.length - 1];
        const shouldSplit =
          !NEWLINE_PARTICLE_ONLY_RE.test(line) &&
          (NEWLINE_HARD_END_RE.test(prev) ||
            (!NEWLINE_DANGLING_END_RE.test(prev) &&
              NEWLINE_NEW_CLAUSE_START_RE.test(line)));
        if (shouldSplit) merged.push(line);
        else merged[merged.length - 1] = prev + line;
      }
      return merged;
    })
    .flatMap((part) => part.split(/(?<=(?:嗎|對不對))/u))
    .flatMap((part) => splitAfterQuestionNe(part))
    .flatMap((part) => splitAfterAckLe(part))
    .flatMap((part) => splitAfterStatedField(part))
    .flatMap((part) =>
      part.split(
        /(?<=.)(?=(?:(?:那|那麼|另外|還有)?(?:麻煩)?(?:想|再)?請問))(?<!(?:那|那麼|另外|還有|麻煩|想|再))/u,
      ),
    )
    .filter(Boolean);
}
function words(text) {
  return foldText(text)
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

const ZH_DIGITS = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
function parseZhInt(raw) {
  if (/^\d+$/u.test(raw)) return Number(raw);
  const s = raw.replace(/廿/gu, "二十");
  if (!/[十百千]/u.test(s)) {
    let n = 0;
    for (const ch of s) {
      if (!Object.hasOwn(ZH_DIGITS, ch)) return null;
      n = n * 10 + ZH_DIGITS[ch];
    }
    return n;
  }
  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (Object.hasOwn(ZH_DIGITS, ch)) {
      current = ZH_DIGITS[ch];
    } else if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch === "千") {
      total += (current || 1) * 1000;
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

const STOP_NOUN_HEAD = "(?:地點|地址|位置|地方|點|處)";
const PICKUP_ROLE_NOUN =
  "(?:(?:上車|出發|搭車|乘車|坐車|搭乘)(?:的?" +
  STOP_NOUN_HEAD +
  ")|起點|出發地(?:點|址)?|接送(?:的?" +
  STOP_NOUN_HEAD +
  "))";
const DROPOFF_ROLE_NOUN =
  "(?:(?<!上)下車(?:的?" +
  STOP_NOUN_HEAD +
  ")|目的地(?:點|址)?|終點|(?:(?:要|想)?去|前往|抵達|到達)的(?:地點|地址|位置|地方|處))";
const B01_PICKUP_VALUE =
  "(?:示例市?)?(?:(?:信義區)?松壽路(?:(?:20|二十)號)?|信義區)";
const B01_DROPOFF_VALUE =
  "(?:示例市?)?(?:(?:南港區)?(?:(?:示例)?南港軟[體件]園區(?:(?:2|二)期)?|園區街(?:(?:3|三)號)?)|南港區|南港)";
const AGENT_REMARK_TIME_LEAD =
  "(?:稍後|待會兒?|等一?下|等會兒?|等等|之後|晚點|馬上|立即|立刻|現在|這就)";
const AGENT_REMARK_DRIVER_SUBJ = "(?:司機|師傅|駕駛|計程車|車輛|車子)";
const AGENT_REMARK_MOD =
  "(?:這邊|這裡|這就|直接|先|再|就|現在|馬上|立即|立刻|稍後|待會兒?|等一?下|等會兒?|等等|很快|將會|將|會|可以|能夠|能|要|也|都)*";
const AGENT_REMARK_BOUNDARY_RE = new RegExp(
  "(?:(?:那|那麼)?" +
    "(?:(?:" +
    AGENT_REMARK_TIME_LEAD +
    ")?(?:我(?:們|這邊)?|(?<!您|你)這邊|客服|[系係]統)" +
    AGENT_REMARK_MOD +
    "(?:(?:幫|為|替)(?:您|你|乘客)|安排|派(?:車|遣|司機|師傅)|叫(?:車|司機|師傅)|(?:請|讓|叫|通知|找|聯絡|聯繫|連絡|配對|媒合)(?:司機|師傅|車子?|計程車|駕駛)|有(?:司機|師傅|車子?|計程車|駕駛)|處理|服務|下單|訂車|建單|送(?:您|你|乘客)|接送)" +
    "|(?:直接|先|再|馬上|立即|立刻|稍後|待會兒?|等一?下|等會兒?|等等|很快|將會|將|會|可以|能夠|能|就|這就)*(?:幫|為|替)(?:您|你|乘客)" +
    "|(?:" +
    AGENT_REMARK_TIME_LEAD +
    ")?(?:這邊)?(?:就)?(?:將會|將|會)(?:有" +
    AGENT_REMARK_DRIVER_SUBJ +
    "|(?:幫|為|替)(?:您|你|乘客)|安排|派(?:車|遣|司機|師傅)|(?:請|叫|通知|找|聯絡|聯繫|連絡)(?:司機|師傅|車子?|計程車|駕駛))" +
    "|(?<![讓等候待請叫給派找便])" +
    AGENT_REMARK_DRIVER_SUBJ +
    "(?:這邊|這裡|也|都|就)*(?:將會|將|會|稍後|待會兒?|等一?下|等會兒?|等等|馬上|立即|立刻|現在|很快|這就)(?:這邊|這裡|直接|稍後|待會兒?|等一?下|等會兒?|等等|馬上|立即|立刻|很快|將|會|就|再|先)*(?:過來|過去|前來|前往|來|去|幫|為|替|接|載|送|到|抵達)" +
    "|" +
    AGENT_REMARK_TIME_LEAD +
    AGENT_REMARK_DRIVER_SUBJ +
    "(?:這邊|這裡|直接|將會|將|會|就|再|先)*(?:過來|過去|前來|前往|來接|去接|來載|去載|來送|去送|幫|為|替)))",
  "u",
);
const AGENT_REMARK_START_RE = new RegExp(
  "^" + AGENT_REMARK_BOUNDARY_RE.source,
  "u",
);
const NEWLINE_HARD_END_RE = /(?:嗎|對不對|呢)$/u;
const NEWLINE_PARTICLE_ONLY_RE =
  /^(?:嗎|呢|吧|喔|哦|對嗎|是嗎|沒錯嗎|正確嗎|對不對|是不是)$/u;
const NEWLINE_DANGLING_END_RE =
  /(?:請問|麻煩|想問|要|想|想要|希望|打算|準備|預計|預估|會|能|能夠|可以|必須|得|才|在|到|去|從|由|往|是|為|於|讓|請|叫|派|給|幫|等|您|你|我|司機|師傅|乘客|(?<!上|下|搭|乘|坐|候|等|叫|用|派)車子?|計程車|駕駛|這邊|這裡|那邊|那裡|比較|方便|一下|再|先|直接|的|幾點(?:鐘|幾分|半)?|幾時|什麼時候|何時)$/u;
const NEWLINE_NEW_CLAUSE_START_RE = new RegExp(
  "^(?:" +
    "(?:請問|想請問|再請問|另外|還有|那請問|那麻煩|麻煩(?:再|請問|確認|提供|告知)|好的|了解|明白|收到)" +
    "|" +
    AGENT_REMARK_BOUNDARY_RE.source +
    "|(?:幾點(?:鐘|幾分|半)?|幾時|什麼時候|何時|幾位|幾名|幾個?人|多少人|人數)" +
    "|(?:(?:是不是|是否)?(?:現在|馬上|立即|立刻|即時)(?:是不是|是否)?(?:要|想|打算|準備|需要|就)?(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘))" +
    "|(?:" +
    PICKUP_ROLE_NOUN +
    "|" +
    DROPOFF_ROLE_NOUN +
    "|(?:出發|上車|派車|叫車|用車|搭車|接送|抵達|到達|下車)時間)" +
    ")",
  "u",
);
const STOP_LINK_PARTICLE =
  "(?:(?:是不是|是否)(?:(?:確定)?(?:要|想|想要|打算|準備|預計)?(?:是在?|在|為|於))?|是?(?:確定)?(?:要|想|想要|希望|打算|準備|預計|會|就|也|定|約|安排)(?:是在?|在|為|於)|是在|就是|是|在|為|於)";
const PICKUP_ROLE_NOUN_RE = new RegExp(PICKUP_ROLE_NOUN, "u");
const DROPOFF_ROLE_NOUN_RE = new RegExp(DROPOFF_ROLE_NOUN, "u");
const UNCLEAR_CUE_RE =
  /不太?清楚|不太?確定|不太?明白|不太?懂|聽不太?清(?:楚)?|聽不太?懂|聽不太?明白|聽不清(?:楚)?|聽不懂|聽不明白|沒有?聽清(?:楚)?|沒有?聽懂|沒有?聽明白|沒有?聽到|沒有?聽見|沒有?收到|沒有?收訊|沒有?訊號|沒有?抓到|沒有?錄到|還沒?記到|沒有?記到|無法確認|無法確定|無法辨識|沒辦法確認|沒辦法確定|辨識不清|不知道|雜訊|斷訊|收訊不(?:良|好|佳)|澄清|請說明|請再說明|請補充|講慢一點|說慢一點/u;
const OPEN_WH_CUE_RE = /哪|什麼|甚麼|啥|怎麼|怎樣|幾|多少|何時|誰/u;
const JOINT_ROUTE_RE =
  /上下車(?:的?(?:地點|地址|位置|地方|點|處|在哪))?|起[訖迄終](?:點|地點|地址|位置|地方|處)?/u;
const BARE_CONFIRM_CLAUSE_RE =
  /^(?:(?:好的|好|了解|明白|收到|那|那麼|所以|請問|麻煩|請|再|再次|先|這邊|我們?|跟您|跟你|向您|向你|幫您|幫你|替您|替你|為您|為你)*(?:確認|核對)(?:一下)?|(?:請問)?(?:這樣|這|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確))$/u;
const QUESTION_OR_ASK_CLAUSE_RE =
  /(?:哪|什麼|甚麼|啥|怎麼|怎樣|幾|多少|何時|誰|嗎|對不對|是不是|是否|有沒有|可不可以|需不需要|願不願意|方不方便|打不打算|呢$|請問|想問|麻煩(?:您|你)?(?:再)?(?:提供|告知|告訴|說明|確認|核對|給|填|再說)|請(?:您|你)?(?:再)?(?:提供|告知|告訴|說明|確認|核對|再說))|(?:(?!不)([\p{Script=Han}])不\1)|(?:([\p{Script=Han}]{2})不\2)/u;
const NEW_QUESTION_CLAUSE_START_RE =
  /^(?:(?:那|那麼|另外|還有)?(?:麻煩)?(?:想|再)?請問|想問|另外|還有|麻煩(?:您|你)?(?:再)?(?:提供|告知|告訴|說明|確認|核對|給|填)|請(?:您|你)?(?:再)?(?:提供|告知|告訴|說明|確認|核對))/u;
const ACK_LEAD_PREFIX_RE = /^(?:好的|了解|明白|收到)/u;
const ACK_LEAD_ONLY_RE =
  /^(?:好的|好|了解|明白|收到|謝謝|感謝|明白了|了解了|知道了|收到了)$/u;
const AGENT_REMARK_CONFIRM_TAIL_RE =
  /(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎)$/u;
const AGENT_REMARK_SAFE_TIME_LEAD =
  "(?:稍後|待會兒?|等一?下|等會兒?|等等|馬上|立即|立刻|現在|這就)";
const AGENT_REMARK_LEAD_OPT = "(?:好的|好|了解|明白|收到|那|那麼|所以)?";
const AGENT_REMARK_SUBJ = "(?:我(?:們|這邊)?|(?<!您|你)這邊|客服|[系係]統)";
const AGENT_REMARK_BEN = "(?:(?:幫|為|替)(?:您|你))";
const BOOKING_ACTION =
  "(?:安排|派(?:遣)?|叫|處理|服務|下單|訂車|建單|叫車|派車|接送)";
const DISPATCH_DRIVER =
  "(?:安排|派(?:遣)?|請|讓|叫|通知|找|聯絡|聯繫|連絡|配對|媒合)" +
  AGENT_REMARK_DRIVER_SUBJ;
// 再 may qualify a question or confirmation. When it qualifies dispatch
// (on either side of 幫您), the single B01 booking cannot supply the facts.
const ADDITIONAL_DISPATCH_RE = new RegExp(
  "(?:再|又|另外|另|多|加|額外|還有)(?:" +
    AGENT_REMARK_SUBJ +
    ")?" +
    AGENT_REMARK_MOD +
    "(?:" +
    AGENT_REMARK_BEN +
    AGENT_REMARK_MOD +
    ")?(?:" +
    BOOKING_ACTION +
    "|" +
    DISPATCH_DRIVER +
    "|一[台臺輛部]車)",
  "u",
);
const AGENT_REMARK_CURRENT_TRIP_OBJ =
  "(?:(?:這趟|這次|本次|現在|馬上|即時)?(?:叫車|派車|用車|訂車|接送|搭車|計程車|車子?)|(?:這趟|這次|本次)(?:的)?(?:行程|訂單|叫車|派車|用車|接送|搭車|計程車|車子?)?|一(?:台|輛|部)(?:計程車|車))";
const AGENT_REMARK_DRIVER_PICKUP_TAIL =
  "(?:(?:在|於|到|去|去到|往)" +
  B01_PICKUP_VALUE +
  "(?:這邊|這裡)?(?:直接|先|再|馬上|立即|立刻|很快)?)?(?:過來|過去|前來|前往|來|去)?(?:接(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|載(?:您|你)(?:(?:到|去|前往|往)" +
  B01_DROPOFF_VALUE +
  ")?|送(?:您|你)(?:到|去|前往|往)" +
  B01_DROPOFF_VALUE +
  "|來接|過來|前來)";
const AGENT_REMARK_CONFIRM_TAIL_OPT =
  "(?:(?:喔|哦|呢|吧|啊|呀)?(?:(?:這樣|這|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確)|嗎|呢|吧))?";
const COMPLETE_B01_AGENT_REMARK_CORE =
  "(?:" +
  "(?:" +
  AGENT_REMARK_SAFE_TIME_LEAD +
  ")?(?:" +
  AGENT_REMARK_SUBJ +
  AGENT_REMARK_MOD +
  "(?:" +
  AGENT_REMARK_BEN +
  AGENT_REMARK_MOD +
  ")?|" +
  AGENT_REMARK_MOD +
  AGENT_REMARK_BEN +
  AGENT_REMARK_MOD +
  ")(?:" +
  BOOKING_ACTION +
  "(?:" +
  AGENT_REMARK_CURRENT_TRIP_OBJ +
  ")?" +
  "|" +
  DISPATCH_DRIVER +
  "(?:" +
  AGENT_REMARK_MOD +
  AGENT_REMARK_DRIVER_PICKUP_TAIL +
  ")?" +
  "|有" +
  AGENT_REMARK_DRIVER_SUBJ +
  AGENT_REMARK_MOD +
  AGENT_REMARK_DRIVER_PICKUP_TAIL +
  "|送(?:您|你)(?:到|去|前往|往)" +
  B01_DROPOFF_VALUE +
  ")" +
  "|" +
  "(?:" +
  AGENT_REMARK_SAFE_TIME_LEAD +
  ")?(?:這邊)?(?:就)?(?:將會|將|會)(?:" +
  "有" +
  AGENT_REMARK_DRIVER_SUBJ +
  AGENT_REMARK_MOD +
  AGENT_REMARK_DRIVER_PICKUP_TAIL +
  "|" +
  AGENT_REMARK_BEN +
  AGENT_REMARK_MOD +
  BOOKING_ACTION +
  "(?:" +
  AGENT_REMARK_CURRENT_TRIP_OBJ +
  ")?" +
  "|(?:安排|派(?:遣)?|請|叫|通知|找|聯絡|聯繫|連絡)" +
  AGENT_REMARK_DRIVER_SUBJ +
  "(?:" +
  AGENT_REMARK_MOD +
  AGENT_REMARK_DRIVER_PICKUP_TAIL +
  ")?)" +
  "|" +
  "(?:" +
  AGENT_REMARK_SAFE_TIME_LEAD +
  ")?(?<![讓等候待請叫給派找便])" +
  AGENT_REMARK_DRIVER_SUBJ +
  "(?:這邊|這裡|也|都|就)*(?:將會|將|會|稍後|待會兒?|等一?下|等會兒?|等等|馬上|立即|立刻|現在|很快|這就)" +
  AGENT_REMARK_MOD +
  AGENT_REMARK_DRIVER_PICKUP_TAIL +
  ")";
const COMPLETE_B01_AGENT_REMARK_RE = new RegExp(
  "^" +
    AGENT_REMARK_LEAD_OPT +
    COMPLETE_B01_AGENT_REMARK_CORE +
    "(?:喔|哦|呢|吧|啊|呀)?$",
  "u",
);
const COMPLETE_B01_AGENT_REMARK_CONFIRM_RE = new RegExp(
  "^" +
    AGENT_REMARK_LEAD_OPT +
    COMPLETE_B01_AGENT_REMARK_CORE +
    AGENT_REMARK_CONFIRM_TAIL_OPT +
    "$",
  "u",
);
function isAgentRemarkConfirmClause(clause) {
  return (
    COMPLETE_B01_AGENT_REMARK_CONFIRM_RE.test(clause) &&
    !QUESTION_OR_ASK_CLAUSE_RE.test(
      clause.replace(AGENT_REMARK_CONFIRM_TAIL_RE, ""),
    )
  );
}
const ACK_CLAUSE_LEAD =
  "(?:您好|你好|好的|好|了解|明白|收到|謝謝|感謝|那|那麼)*";
const ACK_AGENT_ACTOR = "(?:我(?:們|這邊)?|這邊|[系係]統)?";
const ACK_AGENT_MOD_NO_ALREADY =
  "(?:這邊|剛才|剛剛|都|也|(?:幫|為|替)(?:您|你))*";
const ACK_AGENT_MOD = "(?:這邊|剛才|剛剛|已經|已|都|也|(?:幫|為|替)(?:您|你))*";
const ACK_SCOPE_PREFIX =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?|(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?)?";
const ACK_SINGLE_PICKUP =
  "(?:" +
  PICKUP_ROLE_NOUN +
  "(?:(?:這邊|這裡)?(?:(?:是|在|為|於)?" +
  B01_PICKUP_VALUE +
  ")?)?)";
const ACK_SINGLE_DROPOFF =
  "(?:" +
  DROPOFF_ROLE_NOUN +
  "(?:(?:這邊|這裡)?(?:(?:是|在|為|於)?" +
  B01_DROPOFF_VALUE +
  ")?)?)";
const ACK_CONJ = "(?:和|與|跟|及|以及)" + ACK_SCOPE_PREFIX;
const PARTY_FIELD = "(?:(?:乘客|搭車|乘車)?人數|乘客數)";
const TIMING_FIELD = "(?:上車|出發|用車|搭車|叫車|派車|接送)?時間";
const ACK_FIELD_PHRASE =
  "(?:" +
  PARTY_FIELD +
  "|" +
  TIMING_FIELD +
  "|" +
  JOINT_ROUTE_RE.source +
  "|" +
  ACK_SINGLE_PICKUP +
  "(?:" +
  ACK_CONJ +
  ACK_SINGLE_DROPOFF +
  ")?|" +
  ACK_SINGLE_DROPOFF +
  "(?:" +
  ACK_CONJ +
  ACK_SINGLE_PICKUP +
  ")?)";
const ACK_VERB_AFTER_CORE =
  "(?:知道了?|了解了?|瞭解了?|明白了?|收到了?|記下來了?|記下了?|記好了?|記住了?|記到了?|記錄(?:下來|好|完)?了|紀錄(?:下來|好|完)?了|登記(?:好|完)?了|填好了?|填上了?|建好了?|確認(?:好|完|過)?了|已(?:經)?(?:知道|了解|瞭解|明白|收到|記下(?:來)?|記好|記住|記到|記錄|紀錄|登記|填好|填上|建好|確認|好了?)|沒問題了?|OK了?|好了)";
const ACK_AFTER_FIELD_RE = new RegExp(
  "^" +
    ACK_CLAUSE_LEAD +
    ACK_SCOPE_PREFIX +
    ACK_FIELD_PHRASE +
    "(?:這邊|這裡)?" +
    ACK_AGENT_ACTOR +
    ACK_AGENT_MOD +
    ACK_VERB_AFTER_CORE +
    "(?:喔|哦|呢|吧|啊|呀)?$",
  "u",
);
const ACK_BEFORE_WITH_ALREADY_RE = new RegExp(
  "^" +
    ACK_CLAUSE_LEAD +
    ACK_AGENT_ACTOR +
    ACK_AGENT_MOD_NO_ALREADY +
    "已(?:經)?" +
    ACK_AGENT_MOD_NO_ALREADY +
    "(?:知道|了解|瞭解|明白|收到|記下(?:來)?|記好|記住|記到|記錄(?:下來|好|完)?|紀錄(?:下來|好|完)?|登記(?:好|完)?|填好|填上|建好|確認(?:好|完|過)?)" +
    ACK_SCOPE_PREFIX +
    ACK_FIELD_PHRASE +
    "(?:了|完畢|完成|OK|沒問題)?(?:喔|哦|呢|吧|啊|呀)?$",
  "u",
);
const ACK_BEFORE_NO_ALREADY_STRONG_RE = new RegExp(
  "^" +
    ACK_CLAUSE_LEAD +
    ACK_AGENT_ACTOR +
    ACK_AGENT_MOD_NO_ALREADY +
    "(?:收到|記下(?:來)?|記好|記住|記到|填好|填上|建好|確認(?:好|完|過))" +
    ACK_SCOPE_PREFIX +
    ACK_FIELD_PHRASE +
    "(?:了|完畢|完成|OK|沒問題)?(?:喔|哦|呢|吧|啊|呀)?$",
  "u",
);
const ACK_BEFORE_NO_ALREADY_PLAIN_RE = new RegExp(
  "^" +
    ACK_CLAUSE_LEAD +
    ACK_AGENT_ACTOR +
    ACK_AGENT_MOD_NO_ALREADY +
    "(?:知道|了解|瞭解|明白|記錄(?:下來|好|完)?|紀錄(?:下來|好|完)?|登記(?:好|完)?|確認|有)" +
    ACK_SCOPE_PREFIX +
    ACK_FIELD_PHRASE +
    "(?:了|完畢|完成|OK|沒問題)(?:喔|哦|呢|吧|啊|呀)?$",
  "u",
);
// An agent can state knowledge without a final 了. Require a complete,
// compatible field and keep questions, intentions and unknowns out of this path.
const ACK_KNOWN_FIELD_RE = new RegExp(
  "^" +
    ACK_CLAUSE_LEAD +
    "(?:我(?:們|這邊)?|這邊|[系係]統)" +
    ACK_AGENT_MOD +
    "(?:知道|了解|瞭解|明白|記得)" +
    ACK_SCOPE_PREFIX +
    ACK_FIELD_PHRASE +
    "(?:了|喔|哦)?$",
  "u",
);
function isAcknowledgedFieldClause(clause) {
  if (OPEN_WH_CUE_RE.test(clause)) return false;
  if (
    /(?:嗎|呢|對不對|是不是|是否|對吧|沒錯吧|正確嗎|對嗎|是嗎)$/u.test(
      clause,
    ) ||
    /(?:請問|麻煩|請(?:提供|告知|告訴|說明|確認|核對|再說)|想確認|要確認|跟您確認|跟你確認|向您確認|向你確認|再確認|核對)/u.test(
      clause,
    )
  )
    return false;
  if (
    /(?:要|想|想要|需要|希望|必須|得|請|麻煩|能|可以)(?:先|再)?(?:知道|了解|瞭解|明白|清楚|確認|核對|登記|記錄|紀錄|記下|填入|填寫|填)/u.test(
      clause,
    )
  )
    return false;
  if (
    UNCLEAR_CUE_RE.test(clause) ||
    /[不沒未]|還沒|無法|缺少|漏掉|忘記/u.test(clause.replace(/沒問題/gu, ""))
  )
    return false;
  return (
    ACK_KNOWN_FIELD_RE.test(clause) ||
    ACK_AFTER_FIELD_RE.test(clause) ||
    ACK_BEFORE_WITH_ALREADY_RE.test(clause) ||
    ACK_BEFORE_NO_ALREADY_STRONG_RE.test(clause) ||
    ACK_BEFORE_NO_ALREADY_PLAIN_RE.test(clause)
  );
}
const WH_PLACE_EXPLICIT =
  "(?:哪(?:[裡邊兒]|(?:一?[個條段處]|一)?(?:地點|位置|地址|地方|處|門牌(?:號碼)?|路段|路(?!線|程|況|口)|街|大道|行政區|地區|區域|區(?!別|分|間|隔))|(?:一?[個處])?(?:" +
  PICKUP_ROLE_NOUN +
  "|" +
  DROPOFF_ROLE_NOUN +
  "))|(?:什麼|甚麼)(?:地點|地址|位置|地方|處|門牌(?:號碼)?|路段|路(?!線|程|況|口)|街|大道|行政區|地區|區域|區(?!別|分|間|隔)))";
const WH_BARE_PLACE_LOOKAHEAD =
  "(?=$|[呢啊呀喔哦吧嗎]|上車|(?<!上)下車|出發|搭車|乘車|坐車|搭乘|候車|等(?:候|待|您|你|乘客|司機|師傅|車|客)|接客|載客|接(?:您|你|乘客|一下)|載(?:您|你|乘客)|讓(?:您|你|乘客|司機|師傅)|方便|比較|直接|先|再|要|想|去|到|往|前往)";
const WH_PLACE =
  "(?:" + WH_PLACE_EXPLICIT + "|哪" + WH_BARE_PLACE_LOOKAHEAD + ")";
const WH_PLACE_RE = new RegExp(WH_PLACE, "gu");
const WH_PLACE_ANCHORED_RE = new RegExp("^" + WH_PLACE, "u");
const WH_PLACE_FIRST_RE = new RegExp(WH_PLACE, "u");
const DATE_TIMESLOT_TOKEN =
  "(?:哪一?[天日週周月年]|哪一?個?(?:時段|日期|時候|星期|禮拜)|幾月(?:幾[號日])?|星期幾|禮拜幾|週幾)";
const DATE_TIMESLOT_TOKEN_RE = new RegExp(DATE_TIMESLOT_TOKEN, "u");
const TIME_QUERY_BOUNDARY_RE = new RegExp(
  "(?:幾點(?:鐘|幾分|半)?|幾時|什麼時候|何時|" + DATE_TIMESLOT_TOKEN + ")",
  "u",
);
const PLACE_TOKEN_CORE =
  "(?:示例市?)?(?:(?:信義區)?松壽路(?:(?:\\d+|[零〇一二兩三四五六七八九十百千廿]+)號)?|信義區|(?:南港區)?園區街(?:(?:\\d+|[零〇一二兩三四五六七八九十百千廿]+)號)?|(?:南港區)?(?:示例)?南港軟[體件]園區(?:(?:\\d+|[零〇一二兩三四五六七八九十百千廿]+)期)?|南港區|南港)";
const PLACE_TOKEN_RE = new RegExp(PLACE_TOKEN_CORE, "gu");
const PLACE_TOKEN_ANCHORED_RE = new RegExp("^" + PLACE_TOKEN_CORE, "u");
const PLACE_TOKEN_FIRST_RE = new RegExp(PLACE_TOKEN_CORE, "u");
const DIRECTIONAL_PRE_RE = /(?:要去|去到|去|要到|到|往)$/u;
// A direct request (請您到哪裡…) still has a passenger subject. Only
// consume 您 as the addressee of an explicit request for information.
const REPORT_REQUEST =
  "(?:麻煩|請)(?:您|你)(?:再)?(?:提供|告知|告訴我?|說明|再說(?:一次)?|重說(?:一次)?)";
const INFORMATION_LEAD =
  "(?:我(?:們|這邊)?(?:不|還沒)知道|我(?:們|這邊)?想(?:要)?(?:知道|了解|瞭解|確認|核對|問))";
const WH_PLACE_FRAME_LEAD_RE = new RegExp(
  "^(?:您好|你好|好的|好|了解|明白|收到|謝謝|感謝|那|那麼|所以|另外|還有|然後|接著|請問|想請問|再請問|" +
    REPORT_REQUEST +
    "|" +
    INFORMATION_LEAD +
    "|麻煩|請|幫我|跟您|跟你|向您|向你|提供|告知|告訴我?|說明|確認|核對|再說(?:一次)?|重說(?:一次)?|再|再次|重新|先|一下)*",
  "u",
);
const WH_PASSENGER_SUBJ =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?|(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?)?";
const WH_CURRENT_TIME = "(?:今天|現在|馬上|立即|立刻|即時)?";
const WH_PASSENGER_MODAL =
  "(?:(?:是不是|是否|是)?(?:確定)?(?:大概|大約|預計|預估)?(?:今天|現在|馬上|立即|立刻|即時)?(?:會|要|想|想要|希望|打算|準備|需要|能|能夠|可以|先|再|直接|比較|最|才)*)";
const WH_TAXI_RIDE_VERB = "(?:(?:搭|坐|乘)(?:計程車|車)|搭乘|叫車|用車|出發)";
const WH_TAXI_CLAUSE_MOD =
  WH_PASSENGER_MODAL + "(?:" + WH_TAXI_RIDE_VERB + WH_PASSENGER_MODAL + ")?";
const STATED_PASSENGER_PICKUP_PREFIX =
  "(?:(?:從|由|在)" +
  B01_PICKUP_VALUE +
  "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)?(?:之?後)?|(?:" +
  PICKUP_ROLE_NOUN +
  "(?:這邊|這裡)?(?:" +
  STOP_LINK_PARTICLE +
  ")?|(?:上車|出發|搭車|乘車|坐車|搭乘)(?:這邊|這裡)?(?:" +
  STOP_LINK_PARTICLE +
  ")?)" +
  B01_PICKUP_VALUE +
  "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)?(?:之?後)?|(?:上車|搭車|乘車|坐車|搭乘|出發)(?:之)?後)";
const STATED_SERVICE_PICKUP_PREFIX =
  "(?:(?:在|到)" +
  B01_PICKUP_VALUE +
  "(?:這邊|這裡)?)?接(?:到)?(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?(?:之)?後";
const WH_NO_PASSENGER_SUBJ =
  "(?:(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?)?";
const WH_HAS_EXPLICIT_PASSENGER_SUBJ_RE = /^(?:您|你)/u;
const PRE_PICKUP_WH_CORE =
  "(?:" +
  "(?:上車|出發|搭車|乘車|坐車|搭乘)(?:這邊|這裡)?(?:的話)?(?:要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於)" +
  "|" +
  PICKUP_ROLE_NOUN +
  "(?:這邊|這裡)?(?:的話)?(?:(?:是不是|是否|要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於))?" +
  ")";
const PRE_SERVICE_PICKUP_WH_CORE =
  "(?:接您|接你|載您|載你)(?:這邊|這裡)?(?:的話)?(?:要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於)";
const PRE_DROPOFF_WH_CORE =
  "(?:" +
  "(?<!上)下車(?:這邊|這裡)?(?:的話)?(?:要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於)" +
  "|" +
  DROPOFF_ROLE_NOUN +
  "(?:這邊|這裡)?(?:的話)?(?:(?:是不是|是否|要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於))?" +
  ")";
const ANCHORED_PASSENGER_ORIGIN_LEFT_RE = new RegExp(
  "^" + WH_PASSENGER_SUBJ + WH_CURRENT_TIME + WH_PASSENGER_MODAL + "(?:從|由)$",
  "u",
);
const ANCHORED_PASSENGER_LOC_LEFT_RE = new RegExp(
  "^" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    WH_TAXI_CLAUSE_MOD +
    "(?:在|於|是|為|是在|就是)?$",
  "u",
);
const ANCHORED_PASSENGER_DIR_LEFT_RE = new RegExp(
  "^" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    WH_TAXI_CLAUSE_MOD +
    "(?:要去|去到|去|要到|到|往|前往|開往|開去)$",
  "u",
);
const ANCHORED_PASSENGER_STRONG_DROPOFF_LEFT_RE = new RegExp(
  "^(?:" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    "(?:" +
    STATED_PASSENGER_PICKUP_PREFIX +
    "(?:再|就|大概|大約|預計|預估)?" +
    WH_PASSENGER_MODAL +
    "(?:去|去到|到|往|前往|開往|開去)|" +
    WH_PASSENGER_MODAL +
    "(?:前往|開往|開去))|" +
    WH_NO_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    "(?:" +
    STATED_SERVICE_PICKUP_PREFIX +
    "(?:(?:您|你)(?:這邊|這趟|這次|本次)?)?(?:再|就|大概|大約|預計|預估)?" +
    WH_PASSENGER_MODAL +
    "(?:去|去到|到|往|前往|開往|開去)|" +
    WH_PASSENGER_MODAL +
    "(?:送|載)(?:您|你)(?:到|去|前往|往)))$",
  "u",
);
const ANCHORED_PASSENGER_PRE_PICKUP_LEFT_RE = new RegExp(
  "^(?:" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    "(?:的)?" +
    PRE_PICKUP_WH_CORE +
    "|" +
    WH_NO_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    PRE_SERVICE_PICKUP_WH_CORE +
    ")$",
  "u",
);
const ANCHORED_PASSENGER_PRE_DROPOFF_LEFT_RE = new RegExp(
  "^(?:" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    "(?:" +
    STATED_PASSENGER_PICKUP_PREFIX +
    ")?|" +
    WH_NO_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    STATED_SERVICE_PICKUP_PREFIX +
    "(?:(?:您|你)(?:這邊|這趟|這次|本次)?)?" +
    ")(?:的)?" +
    PRE_DROPOFF_WH_CORE +
    "$",
  "u",
);
const WH_DRIVER_SUBJ =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:希望|要|想|需要)?(?:讓|請|叫|給|派)?)?(?:司機|師傅|駕駛|計程車|車子?)(?:這邊|這趟|這次|本次)?";
const WH_DRIVER_MODAL =
  "(?:(?:是不是|是否|是)?(?:確定)?(?:大概|大約|預計|預估)?(?:會|要|想|想要|希望|打算|準備|需要|能|能夠|可以|比較|最|才|先|再|直接)*)";
const ANCHORED_DRIVER_CARRY_DROPOFF_LEFT_RE = new RegExp(
  "^" +
    WH_DRIVER_SUBJ +
    WH_CURRENT_TIME +
    "(?:" +
    STATED_SERVICE_PICKUP_PREFIX +
    "(?:再|就)?)?" +
    WH_DRIVER_MODAL +
    "(?:送|載)(?:您|你)(?:到|去|前往|往)$",
  "u",
);
const ANCHORED_DRIVER_SERVE_LEFT_RE = new RegExp(
  "^" +
    WH_DRIVER_SUBJ +
    WH_CURRENT_TIME +
    WH_DRIVER_MODAL +
    "(?:在|於|到|去|去到|往)?$",
  "u",
);
const SAFE_WHAT_FOLLOW =
  "(?=$|[嗎呢啊呀喔哦吧]|上車|(?<!上)下車|出發|搭車|乘車|坐車|搭乘|要去|去|到|往|前往|抵達|到達|請問|另外|還有|那|跟|和|與|以及)";
const SAFE_PICKUP_WHAT_FOLLOW =
  "(?=$|[嗎呢啊呀喔哦吧]|上車|出發|搭車|乘車|坐車|搭乘)";
const SAFE_DROPOFF_WHAT_FOLLOW = "(?=$|[嗎呢啊呀喔哦吧]|(?<!上)下車|抵達|到達)";
const PICKUP_NON_WH_CORE =
  "(?:" +
  "(?:從|由)(?:什麼|甚麼)" +
  SAFE_PICKUP_WHAT_FOLLOW +
  "|(?:上車|出發|搭車|乘車|坐車|搭乘|接您|接你|載您|載你)(?:(?:這邊|這裡)?(?:的話)?(?:要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於)(?:什麼|甚麼)" +
  SAFE_WHAT_FOLLOW +
  "|的?門牌(?:號碼)?(?:(?:是不是|是否|是|為)?(?:幾號|多少號?|什麼|甚麼))?)" +
  "|" +
  PICKUP_ROLE_NOUN +
  "(?:這邊|這裡)?(?:的話)?(?:(?:是不是|是否|要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於))?(?:(?:什麼|甚麼)" +
  SAFE_WHAT_FOLLOW +
  "|門牌(?:號碼)?(?:(?:是不是|是否|是|為)?(?:幾號|多少號?|什麼|甚麼))?|(?<!月)幾號)" +
  "|(?:松壽路|路|街|大道|門牌)幾號(?:上車|出發|搭車|乘車|坐車|搭乘)" +
  ")";
const DROPOFF_NON_WH_CORE =
  "(?:" +
  "(?:前往|開往|開去|送到|送去|載到|載去)(?:什麼|甚麼)" +
  SAFE_DROPOFF_WHAT_FOLLOW +
  "|(?<!上)下車(?:(?:這邊|這裡)?(?:的話)?(?:要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於)(?:什麼|甚麼)" +
  SAFE_WHAT_FOLLOW +
  "|的?門牌(?:號碼)?(?:(?:是不是|是否|是|為)?(?:幾號|多少號?|什麼|甚麼))?)" +
  "|" +
  DROPOFF_ROLE_NOUN +
  "(?:這邊|這裡)?(?:的話)?(?:(?:是不是|是否|要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於))?(?:(?:什麼|甚麼)" +
  SAFE_WHAT_FOLLOW +
  "|門牌(?:號碼)?(?:(?:是不是|是否|是|為)?(?:幾號|多少號?|什麼|甚麼))?|(?<!月)幾號)" +
  "|(?:園區街|路|街|大道|門牌)幾號(?<!上)下車" +
  ")";
const PICKUP_NON_WH_HEAD_RE = new RegExp("^" + PICKUP_NON_WH_CORE, "u");
const DROPOFF_NON_WH_HEAD_RE = new RegExp("^" + DROPOFF_NON_WH_CORE, "u");
const ANCHORED_PASSENGER_PICKUP_NON_WH_PREFIX_RE = new RegExp(
  "^" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    WH_PASSENGER_MODAL +
    "(?:(?:" +
    DROPOFF_ROLE_NOUN +
    "(?:這邊|這裡)?(?:" +
    STOP_LINK_PARTICLE +
    ")?|(?:要|想)?(?:搭車|乘車|坐車|搭乘|出發)?(?:去|到|前往|往))" +
    B01_DROPOFF_VALUE +
    "(?:這邊|這裡)?(?:(?<!上)下車)?)?(?:的)?$",
  "u",
);
const ANCHORED_PASSENGER_DROPOFF_NON_WH_PREFIX_RE = new RegExp(
  "^(?:" +
    WH_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    WH_PASSENGER_MODAL +
    "(?:" +
    STATED_PASSENGER_PICKUP_PREFIX +
    ")?|" +
    WH_NO_PASSENGER_SUBJ +
    WH_CURRENT_TIME +
    STATED_SERVICE_PICKUP_PREFIX +
    "(?:(?:您|你)(?:這邊|這趟|這次|本次)?)?" +
    ")(?:的)?$",
  "u",
);
const WH_BRIDGE_CONNECTOR_RE = /^(?:之?後)?(?:再|然後|接著|並|和|與|跟|以及)?/u;
const NEXT_STOP_RE = new RegExp(
  "(?:再|(?:然後|接著)(?:請問)?)(?:您|你)?(?:要|想|想要)?(?:從|由|在|去|到|往|前往)?(?:" +
    WH_PLACE +
    "|" +
    PICKUP_ROLE_NOUN +
    "|" +
    DROPOFF_ROLE_NOUN +
    ")",
  "u",
);
const WH_NON_WH_BRIDGE_RE = new RegExp(
  "^(?:那|那麼|另外|還有|然後|接著|並|和|與|跟|以及)?" +
    "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?$",
  "u",
);
const PICKUP_ACTION_RE =
  /(?:(?<![直間轉連銜交承外內迎])接(?:客|人|載(?!(?:您|你|乘客)?(?:到|去|往|前往|過[去來]))|您|你|乘客|各位|大家|上車|走|一下|(?=$|[嗎呢吧喔哦對是]|比較|方便|才|最|會))|載(?:客|人|您|你|乘客)(?!(?:到|去|往|前往|過[去來]))|等(?:候|待)?(?:您|你|乘客)(?!.{0,2}(?<!上)下車)|等(?:候|待)?(?:司機|師傅|車子?|計程車|駕駛)|等(?:客|車)|候車|上車|出發|搭車|乘車|坐車|搭乘)/u;
const DROPOFF_ACTION_RE =
  /(?<!上)下車|抵達|到達|(?:送|載)(?:您|你|乘客)?(?:到|去)/u;
const WH_SPATIAL_MODIFIER_RE =
  /(?:斜?對面|對街|旁邊|一旁|隔壁|附近|周邊|周圍|一帶|轉角|交叉口|路口|方向)/u;
const AMBIGUOUS_DIRECTION_FOLLOW_RE = /(?:方便|停靠|停車|臨停|好停|等)/u;
const NEW_QUESTION_BOUNDARY_RE =
  /(?:(?:那|那麼|另外|還有)?(?:麻煩)?(?:想|再)?請問|另外|還有|麻煩(?:提供|告知|確認|告訴我))/u;
const PARTY_QUERY_BOUNDARY_RE = /(?:幾(?:位|名|個?人)|多少人|人數)/u;
const NEW_STOP_ROLE_NOUN_RE = new RegExp(
  "(?:(?:那|那麼|還有|另外|然後|以及|和|與|跟)?(?:(?:您|你)(?:這邊|這趟|這次|本次)?的?)?(?:" +
    PICKUP_ROLE_NOUN +
    "|" +
    DROPOFF_ROLE_NOUN +
    "))",
  "u",
);
const SAFE_BARE_DIRECTION_FOLLOW_RE = /^(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const TRAILING_NEXT_STOP_CONNECTOR_RE = new RegExp(
  "(?:(?:再|然後|接著|並)?(?:前往|開往|開去|(?:送|載)(?:您|你|乘客)?(?:到|去)|抵達|到達|要去|去到|去|要到|到|往|從|由)|(?:" +
    PICKUP_ROLE_NOUN +
    "|" +
    DROPOFF_ROLE_NOUN +
    ")(?:" +
    "(?:這邊|這裡|那邊|那裡)?" +
    STOP_LINK_PARTICLE +
    ")?|(?:(?<!上)下車|上車|出發|搭車|乘車|坐車|搭乘)(?:這邊|這裡|那邊|那裡)?" +
    STOP_LINK_PARTICLE +
    "|(?:那|那麼|然後|接著|並|還有|另外))$",
  "u",
);
function sliceFollowSegment(text, startIdx) {
  const rest = text.slice(startIdx);
  let endRel = rest.length;
  let bounded = false;
  for (const re of [
    PLACE_TOKEN_FIRST_RE,
    WH_PLACE_FIRST_RE,
    TIME_QUERY_BOUNDARY_RE,
    AGENT_REMARK_BOUNDARY_RE,
    NEW_QUESTION_BOUNDARY_RE,
    PARTY_QUERY_BOUNDARY_RE,
  ]) {
    const match = re.exec(rest);
    if (match && match.index < endRel) {
      endRel = match.index;
      bounded = true;
    }
  }
  const roleMatch = NEW_STOP_ROLE_NOUN_RE.exec(rest);
  if (
    roleMatch &&
    roleMatch.index < endRel &&
    !(
      roleMatch.index > 0 &&
      /^(?:一?[個處])(?:的)?$/u.test(rest.slice(0, roleMatch.index))
    )
  ) {
    endRel = roleMatch.index;
    bounded = true;
  }
  const seg = rest.slice(0, endRel);
  return bounded ? seg.replace(TRAILING_NEXT_STOP_CONNECTOR_RE, "") : seg;
}
function classifyFollowAction(segment) {
  const hasPickup = PICKUP_ACTION_RE.test(segment);
  const hasDropoff = DROPOFF_ACTION_RE.test(segment);
  if (hasPickup && hasDropoff) return "ambiguous";
  if (hasPickup) return "pickup";
  if (hasDropoff) return "dropoff";
  return "none";
}
const STRICT_PASSENGER_ORIGIN_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:候車|上車|出發|搭車|乘車|坐車|搭乘)(?:上車|搭車|乘車|坐車|搭乘|出發)?)(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const STRICT_PASSENGER_PICKUP_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:候車|等車|上車|出發|搭車|乘車|坐車|搭乘)(?:上車|搭車|乘車|坐車|搭乘|出發)?|(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*等(?:候|待)?(?:司機|師傅|車子?|計程車|駕駛)(?:(?:來|去|過來|過去)?(?:接(?:您|你)|上車|搭車|乘車|坐車|搭乘))?|(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:讓|請|叫|給|派)?(?:司機|師傅|駕駛|車子?|計程車)(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|來|去|過來|過去|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|來|去|直接|先|再)*(?:接(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|載(?:您|你)|等(?:候|待)?(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|(?:讓|請|給)(?:您|你)(?:直接|先|再)?(?:上車|搭車|乘車|坐車|搭乘)))(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const STRICT_SERVICE_PICKUP_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:接(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|載(?:您|你)|等(?:候|待)?(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|(?:讓|請|給)(?:您|你)(?:直接|先|再)?(?:上車|搭車|乘車|坐車|搭乘))|(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*接一下)(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
function matchesPassengerWhPickupFollow(follow, hasExplicitPassengerSubj) {
  return (
    STRICT_PASSENGER_PICKUP_FOLLOW_RE.test(follow) ||
    (!hasExplicitPassengerSubj && STRICT_SERVICE_PICKUP_FOLLOW_RE.test(follow))
  );
}
const STRICT_PASSENGER_DROPOFF_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:(?<!上)下車|抵達|到達)|(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:讓|請|叫|給|派)?(?:司機|師傅|駕駛|車子?|計程車)(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|來|去|過來|過去|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:讓|請|給|等(?:候|待)?|送|載)(?:您|你)(?:直接|先|再)?(?<!上)下車)(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const STRICT_SERVICE_DROPOFF_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:讓|請|叫|給|派|等(?:候|待)?)(?:您|你)(?:直接|先|再)?(?:(?<!上)下車|抵達|到達))(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
function matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj) {
  return (
    STRICT_PASSENGER_DROPOFF_FOLLOW_RE.test(follow) ||
    (!hasExplicitPassengerSubj && STRICT_SERVICE_DROPOFF_FOLLOW_RE.test(follow))
  );
}
const STRICT_DRIVER_WH_PICKUP_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:接(?:您|你|上車|一下)|載(?:您|你)|等(?:候|待)?(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|(?:讓|請|給)(?:您|你)(?:直接|先|再)?(?:上車|搭車|乘車|坐車|搭乘))(?:上車|搭車|乘車|坐車|搭乘)?)(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE =
  /^(?:(?:會|可以|能夠|能|要|想|想要|打算|準備|需要|才|才能|比較|最|直接|先|再|這邊|這裡)*(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接|先|再)*(?:讓|請|給|等(?:候|待)?|送|載)(?:您|你)(?:直接|先|再)?(?<!上)下車)(?:這邊|這裡|的話)?(?:呢|啊|呀|喔|哦|吧|嗎)?$/u;
const ORIGIN_DEST_CONTINUATION_RE = new RegExp(
  "^(?:再|然後|接著|並)?(?:前往|開往|開去|要去|去到|去|要到|到|往)(?:" +
    WH_PLACE +
    "|" +
    PLACE_TOKEN_CORE +
    "(?:(?:(?<!上)下車|抵達|到達)?(?:呢|啊|呀|喔|哦|吧)?$))",
  "u",
);
function scanWhPlaceAsks(clause) {
  const matches = [...clause.matchAll(WH_PLACE_RE)];
  let pickup = false;
  let dropoff = false;
  let explicitDropoffDirection = false;
  let ambiguous = false;
  const resolvedSpans = [];
  let prevFollowEnd = 0;
  let coveredEnd = 0;
  for (let idx = 0; idx < matches.length; idx++) {
    const m = matches[idx];
    if (idx > 0 && ambiguous) break;
    const rawLeft = clause.slice(prevFollowEnd, m.index);
    const leftCore =
      idx === 0
        ? rawLeft.replace(WH_PLACE_FRAME_LEAD_RE, "")
        : rawLeft.replace(WH_BRIDGE_CONNECTOR_RE, "");
    const follow = sliceFollowSegment(clause, m.index + m[0].length);
    const followEnd = m.index + m[0].length + follow.length;
    const afterFollow = clause.slice(followEnd);
    const isLast = idx === matches.length - 1;
    const followAction = classifyFollowAction(follow);
    if (followAction === "ambiguous" || WH_SPATIAL_MODIFIER_RE.test(follow)) {
      ambiguous = true;
      break;
    }
    const isPassengerOrigin = ANCHORED_PASSENGER_ORIGIN_LEFT_RE.test(leftCore);
    const isPassengerLoc = ANCHORED_PASSENGER_LOC_LEFT_RE.test(leftCore);
    const isPassengerDir = ANCHORED_PASSENGER_DIR_LEFT_RE.test(leftCore);
    const isPassengerStrongDropoff =
      ANCHORED_PASSENGER_STRONG_DROPOFF_LEFT_RE.test(leftCore);
    const isPassengerPrePickup =
      ANCHORED_PASSENGER_PRE_PICKUP_LEFT_RE.test(leftCore);
    const isPassengerPreDropoff =
      ANCHORED_PASSENGER_PRE_DROPOFF_LEFT_RE.test(leftCore);
    const isAnyPassenger =
      isPassengerOrigin ||
      isPassengerLoc ||
      isPassengerDir ||
      isPassengerStrongDropoff ||
      isPassengerPrePickup ||
      isPassengerPreDropoff;
    const hasExplicitPassengerSubj =
      WH_HAS_EXPLICIT_PASSENGER_SUBJ_RE.test(leftCore);
    const isDriverCarryDropoff =
      !isAnyPassenger && ANCHORED_DRIVER_CARRY_DROPOFF_LEFT_RE.test(leftCore);
    const isDriverServe =
      !isAnyPassenger &&
      !isDriverCarryDropoff &&
      ANCHORED_DRIVER_SERVE_LEFT_RE.test(leftCore);

    let resolvedRole = null;
    let resolvedExplicitDropoff = false;
    if (PICKUP_ROLE_NOUN_RE.test(m[0])) {
      if (
        (isPassengerLoc || isPassengerDir) &&
        (SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow) ||
          matchesPassengerWhPickupFollow(follow, hasExplicitPassengerSubj))
      ) {
        resolvedRole = "pickup";
      } else if (
        isDriverServe &&
        STRICT_DRIVER_WH_PICKUP_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "pickup";
      } else {
        ambiguous = true;
      }
    } else if (DROPOFF_ROLE_NOUN_RE.test(m[0])) {
      if (
        (isPassengerLoc || isPassengerDir || isPassengerStrongDropoff) &&
        (SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow) ||
          matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj))
      ) {
        resolvedRole = "dropoff";
        if (isPassengerDir || isPassengerStrongDropoff)
          resolvedExplicitDropoff = true;
      } else if (
        isDriverCarryDropoff &&
        (SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow) ||
          STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE.test(follow))
      ) {
        resolvedRole = "dropoff";
        resolvedExplicitDropoff = true;
      } else if (
        isDriverServe &&
        STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "dropoff";
      } else {
        ambiguous = true;
      }
    } else if (isDriverCarryDropoff) {
      if (
        (followAction === "none" &&
          SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow)) ||
        STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "dropoff";
        resolvedExplicitDropoff = true;
      } else {
        ambiguous = true;
      }
    } else if (isDriverServe) {
      if (
        followAction === "pickup" &&
        STRICT_DRIVER_WH_PICKUP_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "pickup";
      } else if (
        followAction === "dropoff" &&
        STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "dropoff";
      } else {
        ambiguous = true;
      }
    } else if (isPassengerOrigin) {
      if (STRICT_PASSENGER_ORIGIN_FOLLOW_RE.test(follow)) {
        resolvedRole = "pickup";
      } else if (
        follow === "" &&
        ORIGIN_DEST_CONTINUATION_RE.test(afterFollow)
      ) {
        resolvedRole = "pickup";
      } else {
        ambiguous = true;
      }
    } else if (isPassengerStrongDropoff) {
      if (
        (followAction === "none" &&
          SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow)) ||
        matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "dropoff";
        resolvedExplicitDropoff = true;
      } else {
        ambiguous = true;
      }
    } else if (isPassengerPrePickup) {
      if (
        SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow) ||
        matchesPassengerWhPickupFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "pickup";
      } else {
        ambiguous = true;
      }
    } else if (isPassengerPreDropoff) {
      if (
        SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow) ||
        matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "dropoff";
      } else {
        ambiguous = true;
      }
    } else if (isPassengerDir) {
      if (
        followAction === "pickup" &&
        matchesPassengerWhPickupFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "pickup";
      } else if (
        followAction === "dropoff" &&
        matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "dropoff";
        resolvedExplicitDropoff = true;
      } else if (
        followAction === "none" &&
        !AMBIGUOUS_DIRECTION_FOLLOW_RE.test(follow) &&
        SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow)
      ) {
        resolvedRole = "dropoff";
        resolvedExplicitDropoff = true;
      } else {
        ambiguous = true;
      }
    } else if (isPassengerLoc) {
      if (
        followAction === "pickup" &&
        matchesPassengerWhPickupFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "pickup";
      } else if (
        followAction === "dropoff" &&
        matchesPassengerWhDropoffFollow(follow, hasExplicitPassengerSubj)
      ) {
        resolvedRole = "dropoff";
      } else {
        ambiguous = true;
      }
    } else {
      ambiguous = true;
    }

    if (!resolvedRole) {
      ambiguous = true;
      break;
    }
    if (isLast && afterFollow !== "") {
      const tailNonWh = afterFollow.replace(WH_NON_WH_BRIDGE_RE, "");
      const validTail =
        COMPLETE_B01_AGENT_REMARK_RE.test(afterFollow) ||
        (resolvedRole === "pickup" &&
          ORIGIN_DEST_CONTINUATION_RE.test(afterFollow)) ||
        PICKUP_NON_WH_HEAD_RE.test(tailNonWh) ||
        DROPOFF_NON_WH_HEAD_RE.test(tailNonWh);
      if (!validTail) {
        ambiguous = true;
        break;
      }
    }
    // One origin and one destination. Do not fold two stops of the
    // same role into a single field when the ASR supplies no punctuation.
    if (resolvedRole === "pickup" ? pickup : dropoff) {
      ambiguous = true;
      break;
    }
    if (resolvedRole === "pickup") pickup = true;
    if (resolvedRole === "dropoff") dropoff = true;
    if (resolvedExplicitDropoff) explicitDropoffDirection = true;
    resolvedSpans.push([m.index, m.index + m[0].length]);
    prevFollowEnd = followEnd;
    coveredEnd = followEnd;
  }
  return {
    pickup,
    dropoff,
    explicitDropoffDirection,
    ambiguous,
    resolvedSpans,
    coveredEnd,
  };
}
function hasExplicitDropoffDirection(text) {
  if (scanWhPlaceAsks(text).explicitDropoffDirection) return true;
  for (const m of text.matchAll(PLACE_TOKEN_RE)) {
    const left = text.slice(0, m.index);
    if (!DIRECTIONAL_PRE_RE.test(left)) continue;
    const follow = sliceFollowSegment(text, m.index + m[0].length);
    if (classifyFollowAction(follow) !== "pickup") return true;
  }
  return false;
}
const EXPLICIT_PICKUP_ORIGIN_RE = new RegExp(
  "(?:從|由)(?:" +
    WH_PLACE +
    "|(?:示例市?)?(?:信義區|松壽路|南港區?|園區街|示例南港))",
  "u",
);

function stopRoleFlags(text) {
  const dropoff =
    DROPOFF_ROLE_NOUN_RE.test(text) ||
    /(?<!上)下車|前往|開往|開去|送到|送去|載到|載去|抵達|到達/u.test(text) ||
    hasExplicitDropoffDirection(text);
  const strongPickup =
    PICKUP_ROLE_NOUN_RE.test(text) ||
    /上車|接客|載客|接您|接你|載您|載你|等(?:候|待)?(?:您|你|乘客)(?!.{0,2}(?<!上)下車)|等(?:候|待)?(?:司機|師傅|車子?|計程車|駕駛)|等(?:客|車)|候車/u.test(
      text,
    ) ||
    EXPLICIT_PICKUP_ORIGIN_RE.test(text) ||
    /出發(?!.{0,2}(?:去|到|前往|往))/u.test(text);
  const pickup =
    strongPickup || (!dropoff && /搭車|乘車|坐車|搭乘/u.test(text));
  return { pickup, dropoff };
}

function hasSwappedStopRole(clauses) {
  const linkParticle = "(?:這邊|這裡|那邊|那裡)?" + STOP_LINK_PARTICLE;
  const pickupVerb = "(?:上車|出發|接客|載客|搭車|乘車|坐車|搭乘)";
  const strongPickupVerbAt = "(?:上車|出發|接客|載客)";
  const softPickupVerbAt = "(?:搭車|乘車|坐車|搭乘)";
  const softPickupNonAtLink =
    "(?:這邊|這裡|那邊|那裡)?(?:(?:是不是|是否)(?:為)?|是在|就是|是|為|於)";
  const softPickupAtLink =
    "(?:這邊|這裡|那邊|那裡)?(?:(?:是不是|是否)?(?:確定)?(?:要|想|想要|希望|打算|準備|預計|會|就|也|定|約|安排)?)?在";
  const dropoffVerb = "(?:(?<!上)下車)";
  const prePickupStrongRe = new RegExp(
    "(?:從|由|" +
      PICKUP_ROLE_NOUN +
      "(?:" +
      linkParticle +
      ")?|" +
      strongPickupVerbAt +
      linkParticle +
      "|" +
      softPickupVerbAt +
      softPickupNonAtLink +
      ")$",
    "u",
  );
  const prePickupSoftAtRe = new RegExp(
    softPickupVerbAt + softPickupAtLink + "$",
    "u",
  );
  const preDropoffStrongRe = new RegExp(
    "(?:" +
      DROPOFF_ROLE_NOUN +
      "(?:" +
      linkParticle +
      ")?|" +
      dropoffVerb +
      linkParticle +
      "|前往|開往|開去|送到|送去|載到|載去|到達|抵達)$",
    "u",
  );
  const barePrePickupRe = new RegExp(pickupVerb + "$", "u");
  const barePreDropoffRe = /(?:(?<!上)下車|要去|去到|去|要到|到|往)$/u;
  const postPickupEqRe = new RegExp(
    "^(?:是不是|是否為?|就是|是|為)(?:(?:您|你)?(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      PICKUP_ROLE_NOUN,
    "u",
  );
  const postDropoffEqRe = new RegExp(
    "^(?:是不是|是否為?|就是|是|為)(?:(?:您|你)?(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN,
    "u",
  );
  const nextFieldLabelForNextPlaceRe = new RegExp(
    "^(?:(?:" +
      PICKUP_ROLE_NOUN +
      "|" +
      DROPOFF_ROLE_NOUN +
      ")(?:" +
      linkParticle +
      ")?|(?:" +
      pickupVerb +
      "|" +
      dropoffVerb +
      ")" +
      linkParticle +
      ")$",
    "u",
  );
  const verbAtBoundaryRe = new RegExp(
    "^(?:" +
      pickupVerb +
      "|" +
      dropoffVerb +
      ")(?:(?:確定)?(?:要|想|想要|希望|打算|準備|預計|會|就|也)?)?在$",
    "u",
  );
  const bareBoundaryVerbRe = new RegExp(
    "^(?:" + pickupVerb + "|" + dropoffVerb + "|抵達|到達)$",
    "u",
  );
  const nextFieldRoleAskRe = new RegExp(
    "^(?:(?:那|那麼|另外|還有)?(?:麻煩)?(?:想|再)?請問)?(?:(?:您|你)(?:這邊|這趟|這次|本次)?的?)?(?:" +
      PICKUP_ROLE_NOUN +
      "|" +
      DROPOFF_ROLE_NOUN +
      ")(?:" +
      linkParticle +
      ")?(?:哪|什麼|甚麼|啥)",
    "u",
  );
  const nextFieldVerbAskRe = new RegExp(
    "^(?:" +
      pickupVerb +
      "|" +
      dropoffVerb +
      ")" +
      linkParticle +
      "(?:哪|什麼|甚麼|啥)",
    "u",
  );

  for (const clause of clauses) {
    const matches = [...clause.matchAll(PLACE_TOKEN_RE)];
    if (!matches.length) continue;
    const items = matches.map((m, i) => {
      const token = m[0];
      const prevEnd =
        i === 0 ? 0 : matches[i - 1].index + matches[i - 1][0].length;
      const nextStart =
        i + 1 === matches.length ? clause.length : matches[i + 1].index;
      const leftGap = clause.slice(prevEnd, m.index);
      const rightGap = clause.slice(m.index + token.length, nextStart);
      const strongPrePickup = prePickupStrongRe.test(leftGap);
      const prePickupSoftAt = prePickupSoftAtRe.test(leftGap);
      const strongPreDropoff = preDropoffStrongRe.test(leftGap);
      const barePrePickup = barePrePickupRe.test(leftGap);
      const barePreDropoff = barePreDropoffRe.test(leftGap);
      const postPickupEq = postPickupEqRe.test(rightGap);
      const postDropoffEq = postDropoffEqRe.test(rightGap);
      const hasPre =
        strongPrePickup ||
        prePickupSoftAt ||
        strongPreDropoff ||
        barePrePickup ||
        barePreDropoff;
      const suppressTerminalPostAction =
        i + 1 === matches.length &&
        (nextFieldRoleAskRe.test(rightGap) ||
          (hasPre && nextFieldVerbAskRe.test(rightGap)));
      const isExactBoundary =
        i + 1 < matches.length &&
        (verbAtBoundaryRe.test(rightGap) ||
          nextFieldLabelForNextPlaceRe.test(rightGap) ||
          bareBoundaryVerbRe.test(rightGap));
      let postPickupAction = false;
      let postDropoffAction = false;
      if (!suppressTerminalPostAction) {
        if (isExactBoundary) {
          postPickupAction =
            /^(?:上車|出發|接客|載客|搭車|乘車|坐車|搭乘)/u.test(rightGap);
          postDropoffAction = /^(?:(?<!上)下車|抵達|到達)/u.test(rightGap);
        } else {
          const follow = sliceFollowSegment(clause, m.index + token.length);
          const action = classifyFollowAction(follow);
          postPickupAction = action === "pickup" || action === "ambiguous";
          postDropoffAction = action === "dropoff" || action === "ambiguous";
        }
      }
      return {
        isPickupPlace: /松壽路|信義區/u.test(token),
        isDropoffPlace: /南港|園區街/u.test(token),
        rightGap,
        strongPrePickup,
        prePickupSoftAt,
        strongPreDropoff,
        barePrePickup,
        barePreDropoff,
        postPickup: postPickupAction || postPickupEq,
        postDropoff: postDropoffAction || postDropoffEq,
        postPickupEq,
        postDropoffEq,
      };
    });
    for (let i = items.length - 2; i >= 0; i--) {
      const curr = items[i];
      const next = items[i + 1];
      const currHasPre =
        curr.strongPrePickup ||
        curr.prePickupSoftAt ||
        curr.strongPreDropoff ||
        curr.barePrePickup ||
        curr.barePreDropoff;
      const nextHasPost = next.postPickup || next.postDropoff;
      if (verbAtBoundaryRe.test(curr.rightGap)) {
        if (!currHasPre && nextHasPost) {
          next.strongPrePickup = false;
          next.prePickupSoftAt = false;
          next.strongPreDropoff = false;
        } else {
          curr.postPickup = curr.postPickupEq;
          curr.postDropoff = curr.postDropoffEq;
        }
      } else if (nextFieldLabelForNextPlaceRe.test(curr.rightGap)) {
        curr.postPickup = curr.postPickupEq;
        curr.postDropoff = curr.postDropoffEq;
      } else if (bareBoundaryVerbRe.test(curr.rightGap)) {
        if (currHasPre && !nextHasPost) {
          curr.postPickup = curr.postPickupEq;
          curr.postDropoff = curr.postDropoffEq;
        } else if (!currHasPre && nextHasPost) {
          next.barePrePickup = false;
          next.barePreDropoff = false;
        }
      }
    }
    for (const item of items) {
      const prePickup =
        item.strongPrePickup ||
        item.barePrePickup ||
        (!item.postDropoff && item.prePickupSoftAt);
      const preDropoff =
        item.strongPreDropoff || (!item.postPickup && item.barePreDropoff);
      if (item.isPickupPlace && (preDropoff || item.postDropoff)) return true;
      if (item.isDropoffPlace && (prePickup || item.postPickup)) return true;
    }
  }
  return false;
}

const CONFIRM_FRAME_PREFIX =
  "(?:(?:我(?:們|這邊)?|這邊)?(?:先|再|再次|重新)?(?:想(?:要)?|要)?(?:跟您|跟你|向您|向你|幫您|幫你|替您|替你|為您|為你)?(?:先|再|再次|重新)?(?:核對|確認)(?:一下)?)";
const AFFIRM_LEAD = new RegExp(
  "^(?:您好|你好|好的|好|了解|明白|收到|謝謝|感謝|那|那麼|所以|請問|想請問|再請問|麻煩|請|" +
    CONFIRM_FRAME_PREFIX +
    ")*",
  "u",
);
const AFFIRM_TAIL =
  /(?:喔|哦|呢|吧)?(?:(?:這樣|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是)|嗎|對|沒錯|正確)$/u;
const EXACT_PICKUP_VALUE = "(?:示例市?)?(?:信義區)?松壽路(?:20|二十)號";
const EXACT_DROPOFF_VALUE =
  "(?:示例市?)?(?:南港區)?(?:(?:示例)?南港軟[體件]園區(?:2|二)期|園區街(?:3|三)號)";
const SUBJ_MODAL =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要)?|(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要)?)";
const NO_SUBJ_MODAL =
  "(?:(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要)?)";
const AFFIRM_PICKUP_SCHEMAS = [
  new RegExp(
    "^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      PICKUP_ROLE_NOUN +
      "(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      EXACT_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:上車|出發|搭車|乘車|坐車|搭乘)(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      EXACT_PICKUP_VALUE +
      "(?:這邊|這裡)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:從|由)" +
      EXACT_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:在|到)?" +
      EXACT_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)$",
    "u",
  ),
  new RegExp(
    "^" +
      NO_SUBJ_MODAL +
      "(?:在|到)?" +
      EXACT_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:接您|接你|載您|載你)$",
    "u",
  ),
  new RegExp(
    "^" +
      EXACT_PICKUP_VALUE +
      "(?:是不是|是否為?|就是|是|為)(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      PICKUP_ROLE_NOUN +
      "$",
    "u",
  ),
];
const AFFIRM_DROPOFF_SCHEMAS = [
  new RegExp(
    "^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN +
      "(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      EXACT_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:下車|抵達|到達)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?<!上)下車(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      EXACT_DROPOFF_VALUE +
      "(?:這邊|這裡)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:去|去到|到|前往|開往|開去|抵達|到達)" +
      EXACT_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:下車|抵達|到達)?$",
    "u",
  ),
  new RegExp(
    "^" +
      NO_SUBJ_MODAL +
      "(?:送到|送去|載到|載去)" +
      EXACT_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:下車|抵達|到達)?$",
    "u",
  ),
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "在?" +
      EXACT_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:下車|抵達|到達)$",
    "u",
  ),
  new RegExp(
    "^" +
      EXACT_DROPOFF_VALUE +
      "(?:是不是|是否為?|就是|是|為)(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN +
      "$",
    "u",
  ),
];
const AFFIRM_PARTY_SCHEMA =
  /^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?(?:乘客(?:人數|數)?|搭車(?:人數|數)?|人數)(?:是不是|是否|總共|一共|共|只有|僅有|就是|是|為|有)*|(?:您|你)(?:這邊|這趟|這次|本次)?(?:是不是|是否|總共|一共|共|只有|僅有|就|是|為|有)*|(?:是不是|是否|總共|一共|共|只有|僅有|就|是|為|有)*)(?:(?:您|你)?(?:1|一)(?:位|名|個?人)(?:乘客)?|單獨(?:1|一)(?:位|名|個?人))(?:乘客)?(?:搭車|乘車|搭乘|出發|上車|坐車)?$/u;
const AFFIRM_TIMING_SCHEMAS = [
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:現在|馬上|立即|立刻|即時)(?:就|要|就要|想|打算)?(?:出發|上車|叫車|用車|搭車|乘車|派車|安排|接送)?$",
    "u",
  ),
  new RegExp(
    "^" +
      NO_SUBJ_MODAL +
      "(?:現在|馬上|立即|立刻|即時)(?:就|要|就要|想|打算)?(?:接您|接你|載您|載你)$",
    "u",
  ),
  /^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?(?:出發|上車|用車|搭車|叫車|派車|接送)?時間(?:是不是|是否|就是|是|為)(?:現在|馬上|立即|立刻|即時)(?:出發|上車)?$/u,
];

function matchesAffirmCore(core, field) {
  if (!core) return false;
  if (field === "pickup")
    return AFFIRM_PICKUP_SCHEMAS.some((re) => re.test(core));
  if (field === "dropoff")
    return AFFIRM_DROPOFF_SCHEMAS.some((re) => re.test(core));
  if (field === "party") return AFFIRM_PARTY_SCHEMA.test(core);
  if (field === "timing")
    return AFFIRM_TIMING_SCHEMAS.some((re) => re.test(core));
  if (field === "route") {
    for (let i = 1; i < core.length; i++) {
      const left = core.slice(0, i);
      const right = core.slice(i);
      if (
        (matchesAffirmCore(left, "pickup") &&
          matchesAffirmCore(right, "dropoff")) ||
        (matchesAffirmCore(left, "dropoff") &&
          matchesAffirmCore(right, "pickup"))
      )
        return true;
    }
    return false;
  }
  return false;
}

function isExactAffirmativeProposition(norm, field) {
  const core = norm.replace(AFFIRM_LEAD, "").replace(AFFIRM_TAIL, "");
  return matchesAffirmCore(core, field);
}

const POLAR_LEAD = new RegExp(
  "^(?:您好|你好|好的|好|了解|明白|收到|謝謝|感謝|那|那麼|所以|另外|還有|請問|想請問|再請問|麻煩|請|" +
    CONFIRM_FRAME_PREFIX +
    ")*",
  "u",
);
const POLAR_TAIL =
  /(?:喔|哦|呢|吧|啊|呀)?(?:(?:這樣|這|是|都)?(?:對嗎|正確嗎|沒錯嗎|沒錯吧|對不對|對吧|是嗎|是不是|是否正確)|嗎|呢|吧|對|沒錯|正確)?$/u;
const POLAR_AGENT_REMARK_TAIL_RE = new RegExp(
  COMPLETE_B01_AGENT_REMARK_CORE + AGENT_REMARK_CONFIRM_TAIL_OPT + "$",
  "u",
);
const POLAR_PASSENGER_SUBJ_MODAL =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要|可以|會)?|(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要)?)";
const POLAR_NO_SUBJ_MODAL =
  "(?:(?:是不是|是否|是)?(?:確定)?(?:要|想|想要|希望|打算|準備|需要|可以|會)?)";
const POLAR_DRIVER_SUBJ_MODAL =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:希望|要|想|需要)?(?:讓|請|叫|給|派)?)?(?:司機|師傅|駕駛|計程車|車子?)(?:這邊|這趟|這次|本次)?(?:是不是|是否|是)?(?:確定)?(?:會|要|想|想要|希望|打算|準備|需要|可以|能|能夠)*";
const POLAR_PASSENGER_PICKUP_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接)?(?:上車|出發|搭車|乘車|坐車|搭乘|等(?:候|待)?(?:司機|師傅|車子?|計程車|駕駛)(?:(?:來|過來)?接(?:您|你))?|(?:讓|請|叫|給|派)(?:司機|師傅|駕駛|車子?|計程車)(?:直接|先|再|來|過來)?(?:接(?:您|你)(?:上車|搭車)?|載(?:您|你)))";
const POLAR_NO_SUBJ_PICKUP_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接)?(?:接(?:您|你)(?:上車|搭車)?|載(?:您|你)|(?:讓|請|給)(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)|等(?:候|待)?(?:您|你)(?:上車|搭車)?)";
const POLAR_PASSENGER_DROPOFF_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接)?(?:(?<!上)下車|抵達|到達)";
const POLAR_NO_SUBJ_DROPOFF_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|直接)?(?:讓(?:您|你)(?<!上)下車|等(?:候|待)?(?:您|你)(?<!上)下車)";
const POLAR_DRIVER_PICKUP_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|來|直接)?(?:接(?:您|你|上車|一下)|載(?:您|你)|等(?:候|待)?(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)?|(?:讓|請|給)(?:您|你)(?:直接|先|再|來)?(?:上車|搭車|乘車|坐車|搭乘))(?:上車|搭車|乘車|坐車|搭乘)?";
const POLAR_DRIVER_DROPOFF_POST_ACTION =
  "(?:(?:比較)?方便(?:您|你)?|才能|可以|會|來|直接)?(?:(?:讓|請|給|等(?:候|待)?)(?:您|你)(?:直接|先|再|來)?(?<!上)下車)";
const POLAR_PICKUP_SCHEMAS = [
  new RegExp(
    "^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      PICKUP_ROLE_NOUN +
      "(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:上車|出發|搭車|乘車|坐車|搭乘)?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?:上車|出發|搭車|乘車|坐車|搭乘)(?:這邊|這裡)?(?:" +
      STOP_LINK_PARTICLE +
      ")?" +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?:從|由)" +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?(?:" +
      POLAR_PASSENGER_PICKUP_POST_ACTION +
      ")?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?:在|到)?" +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_PASSENGER_PICKUP_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_NO_SUBJ_MODAL +
      "(?:在|到)?" +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_NO_SUBJ_PICKUP_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_DRIVER_SUBJ_MODAL +
      "(?:在|於|到|去|去到|往)" +
      B01_PICKUP_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_DRIVER_PICKUP_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      B01_PICKUP_VALUE +
      "(?:是不是|是否為?|就是|是|為)(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      PICKUP_ROLE_NOUN +
      "$",
    "u",
  ),
];
const POLAR_DROPOFF_SCHEMAS = [
  new RegExp(
    "^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN +
      "(?:這邊|這裡)?" +
      STOP_LINK_PARTICLE +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:(?<!上)下車|抵達|到達)?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?<!上)下車(?:這邊|這裡)?(?:" +
      STOP_LINK_PARTICLE +
      ")?" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?:搭車|乘車|坐車|搭乘)?(?:去|去到|到|前往|開往|開去|抵達|到達)" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:" +
      POLAR_PASSENGER_DROPOFF_POST_ACTION +
      ")?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_NO_SUBJ_MODAL +
      "(?:送到|送去|載到|載去)" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:" +
      POLAR_PASSENGER_DROPOFF_POST_ACTION +
      "|" +
      POLAR_NO_SUBJ_DROPOFF_POST_ACTION +
      ")?$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_PASSENGER_SUBJ_MODAL +
      "(?:搭車|乘車|坐車|搭乘)?在?" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_PASSENGER_DROPOFF_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_NO_SUBJ_MODAL +
      "在?" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_NO_SUBJ_DROPOFF_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_DRIVER_SUBJ_MODAL +
      "(?:在|於|到|去|去到|往)?" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?" +
      POLAR_DRIVER_DROPOFF_POST_ACTION +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      POLAR_DRIVER_SUBJ_MODAL +
      "(?:送|載)(?:您|你)(?:到|去|前往|往)" +
      B01_DROPOFF_VALUE +
      "(?:這邊|這裡)?(?:(?<!上)下車|抵達|到達)?$",
    "u",
  ),
  new RegExp(
    "^" +
      B01_DROPOFF_VALUE +
      "(?:是不是|是否為?|就是|是|為)(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN +
      "$",
    "u",
  ),
];
const POLAR_PARTY_SCHEMA =
  /^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?(?:乘客(?:人數|數)?|搭車(?:人數|數)?|人數)(?:是不是|是否|總共|一共|共|只有|僅有|就是|是|為|有)*|(?:您|你)(?:這邊|這趟|這次|本次)?(?:是不是|是否|總共|一共|共|只有|僅有|就|是|為|有)*|(?:是不是|是否|總共|一共|共|只有|僅有|就|是|為|有)*)(?:(?:您|你)?(?:1|一)(?:位|名|個?人)(?:乘客)?|單獨(?:1|一)(?:位|名|個?人))(?:乘客)?(?:(?:要|想|想要|打算|準備)?(?:搭車|乘車|搭乘|出發|上車|坐車))?$/u;
const POLAR_TIMING_SCHEMAS = [
  new RegExp(
    "^" +
      SUBJ_MODAL +
      "(?:現在|馬上|立即|立刻|即時)(?:是不是|是否)?(?:馬上|立即|立刻|就|要|就要|想|打算|準備|需要|可以|就可以)*(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘|派車|安排|接送)(?:(?:去|去到|到|往|前往)" +
      B01_DROPOFF_VALUE +
      ")?$",
    "u",
  ),
  new RegExp(
    "^" +
      NO_SUBJ_MODAL +
      "(?:現在|馬上|立即|立刻|即時)(?:是不是|是否)?(?:馬上|立即|立刻|就|要|就要|想|打算|準備|需要|可以|就可以)*(?:接您|接你|載您|載你)(?:(?:去|去到|到|往|前往)" +
      B01_DROPOFF_VALUE +
      ")?$",
    "u",
  ),
  new RegExp("^" + SUBJ_MODAL + "(?:現在|馬上|立即|立刻|即時)的?$", "u"),
  /^(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:的)?)?(?:出發|上車|用車|搭車|叫車|派車|接送)?時間(?:是不是|是否|就是|是|為)(?:現在|馬上|立即|立刻|即時)(?:出發|上車|叫車|用車|搭車)?$/u,
];
const IMMEDIATE_CHOICE_PROPOSITION_RE = new RegExp(
  "^" +
    SUBJ_MODAL +
    "(?:(?:現在|馬上|立即|立刻|即時)(?:就|要|就要|想|打算|準備|需要)?(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘)?(?:還是|或者|或是|或)(?:預約|預定)(?:叫車|用車|出發|上車|搭車)?|(?:預約|預定)(?:叫車|用車|出發|上車|搭車)?(?:還是|或者|或是|或)(?:現在|馬上|立即|立刻|即時)(?:就|要|就要|想|打算|準備|需要)?(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘)?)$",
  "u",
);
function stripPolarFrame(clause) {
  const withoutRemark = AGENT_REMARK_START_RE.test(clause)
    ? clause
    : clause.replace(POLAR_AGENT_REMARK_TAIL_RE, "");
  return withoutRemark.replace(POLAR_LEAD, "").replace(POLAR_TAIL, "");
}
function matchesPolarCore(core, field) {
  if (!core) return false;
  if (field === "pickup")
    return POLAR_PICKUP_SCHEMAS.some((re) => re.test(core));
  if (field === "dropoff")
    return POLAR_DROPOFF_SCHEMAS.some((re) => re.test(core));
  if (field === "party") return POLAR_PARTY_SCHEMA.test(core);
  if (field === "timing")
    return POLAR_TIMING_SCHEMAS.some((re) => re.test(core));
  if (field === "route") {
    for (let i = 1; i < core.length; i++) {
      const left = core.slice(0, i);
      const right = core.slice(i).replace(/^(?:和|與|跟|再|然後|接著|並)/u, "");
      if (
        (matchesPolarCore(left, "pickup") &&
          matchesPolarCore(right, "dropoff")) ||
        (matchesPolarCore(left, "dropoff") && matchesPolarCore(right, "pickup"))
      )
        return true;
    }
    return false;
  }
  return false;
}
function isPolarB01Clause(clause, field) {
  if (OPEN_WH_CUE_RE.test(clause) || AGENT_REMARK_START_RE.test(clause))
    return false;
  return matchesPolarCore(stripPolarFrame(clause), field);
}
const OPEN_ASK_LEAD =
  "^(?:您好|你好|好的|好|了解|明白|收到|謝謝|感謝|那|那麼|所以|另外|還有)*" +
  "(?:" +
  REPORT_REQUEST +
  "|" +
  INFORMATION_LEAD +
  "|" +
  "(?:麻煩|請|再|再次|重新|先|幫我|跟您|跟你|向您|向你|我)*(?:想|再)?(?:請問|問一下|提供|告知|告訴我?|說明|確認|核對|再說(?:一次)?|重說(?:一次)?))*" +
  "(?:一下)?";
const BARE_PROMPT_LEAD =
  OPEN_ASK_LEAD + "(?:您|你)?(?:這邊|這趟|這次|本次)?(?:要|想)?(?:的)?";
const BARE_PROMPT_TAIL =
  "(?:這邊|這裡|的話)?(?:(?:是|為|在)?(?:呢|喔|哦|吧|啊|呀))?$";
const POLITE_OR_ACK_ONLY_RE =
  /^(?:您好|你好|哈囉|喂|不好意思|抱歉|對不起|好的|好|了解|明白|收到|謝謝|感謝|明白了|了解了|知道了|收到了|我(?:們|這邊)?(?:已經?)?(?:知道了?|了解了?|瞭解了?|明白了?|收到了?|記下了?|記下來了?|記好了?|記住了?)|請問|想請問|再請問|麻煩(?:您|你)?(?:一下)?|那|那麼|所以|另外|還有)+$/u;
const EXPLICIT_POLAR_MARKER_RE = /(?:嗎|對不對|對吧|沒錯吧|是不是|是否)/u;
const WH_CONFLICT_POLAR_RE =
  /(?:嗎|對不對|有沒有|可不可以|需不需要|願不願意|方不方便|打不打算)/u;
const OPEN_WH_LEAD_RE = new RegExp(OPEN_ASK_LEAD, "u");
const OPEN_WH_TAIL_RE = /(?:呢|喔|哦|吧|啊|呀)?$/u;
function stripOpenWhFrame(clause) {
  const withoutRemark = AGENT_REMARK_START_RE.test(clause)
    ? clause
    : clause.replace(POLAR_AGENT_REMARK_TAIL_RE, "");
  return withoutRemark
    .replace(OPEN_WH_LEAD_RE, "")
    .replace(OPEN_WH_TAIL_RE, "");
}
// Test the unstripped turn. 另外幾位 asks for an additional group,
// whereas 另外請問幾位 and 再請問幾位 still ask for the total.
const ADDITIONAL_PASSENGER_RE =
  /(?:另外|另有|額外|再加|多加|多|再)(?:有|加上?|要|是)?(?:乘客)?(?:(?:幾|多少|1|一)(?:位|名|個?人)(?!座)|(?:搭車|乘車)?人數|乘客數)/u;
const OPEN_PARTY_SCHEMAS = [
  /^(?:(?:您|你)們?(?:這邊|這趟|這次|本次)?(?:的)?|(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?)?(?:乘客(?:這邊)?(?:總共|一共|共|大概|大約|預計|預估|會|要|想|想要|打算|準備|是|為|有)*|(?:總共|一共|共|大概|大約|預計|預估|會|要|想|想要|打算|準備|是|為|有)*)(?:幾(?:位|名|個?人)|多少(?:位|名|個?人))(?:乘客|客人|旅客)?(?:(?:要|想|想要|打算|準備|需要|會|來)?(?:搭車|乘車|坐車|搭乘|上車|出發|同行|搭|坐|乘))?$/u,
  /^(?:(?:您|你)們?(?:這邊|這趟|這次|本次)?(?:的)?|(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?)?(?:要|想)?(?:的)?(?:(?:乘客|搭車|乘車|坐車|搭乘)?人數|乘客數)(?:這邊|這裡|的話)?(?:大概|大約|預計|預估|總共|一共|共|會|要|想|是|為|有)*(?:幾(?:位|名|個?人)?|多少(?:位|名|個?人)?)$/u,
];
function isOpenPartyClause(clause) {
  if (AGENT_REMARK_START_RE.test(clause) || WH_CONFLICT_POLAR_RE.test(clause))
    return false;
  const core = stripOpenWhFrame(clause);
  return OPEN_PARTY_SCHEMAS.some((re) => re.test(core));
}
const OPEN_TIMING_WH_CORE =
  "(?:幾點(?:鐘|幾分|半)?|幾時|(?:什麼|甚麼)時候|何時|(?:什麼|甚麼|哪一?個?)的?(?:時間|時段|日期)|" +
  DATE_TIMESLOT_TOKEN +
  "|幾[號日])";
const OPEN_TIMING_WH_NON_BARE_DAY =
  "(?:幾點(?:鐘|幾分|半)?|幾時|(?:什麼|甚麼)時候|何時|(?:什麼|甚麼|哪一?個?)的?(?:時間|時段|日期)|" +
  DATE_TIMESLOT_TOKEN +
  ")";
const OPEN_TIMING_PASSENGER_DEP_VERB =
  "(?:出發|上車|搭車|乘車|坐車|搭乘|用車|叫車)";
const OPEN_TIMING_PASSENGER_DEP_NOUN =
  "(?:出發|上車|搭車|乘車|坐車|搭乘|用車|叫車)";
const OPEN_TIMING_SERVICE_DEP_NOUN = "(?:派車|接送)";
const OPEN_TIMING_SUBJ_LEAD =
  "(?:(?:您|你)(?:這邊|這趟|這次|本次)?(?:今天)?(?:的)?|(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?|(?:今天)?)";
const OPEN_TIMING_NO_PASSENGER_SUBJ_LEAD =
  "(?:(?:這趟|這次|本次)(?:叫車|搭車|乘車|坐車|搭乘)?(?:的)?|(?:今天)?)";
const OPEN_TIMING_PASSENGER_PRE_MOD =
  "(?:大概|大約|預計|預估|希望|打算|準備|計劃|計畫|需要|想要|想|要|會|能|能夠|可以|是|在|於)*";
const OPEN_TIMING_PASSENGER_POST_MOD =
  "(?:以前|之前|前|左右|前後|以內|內|大概|大約|預計|預估|會|要|想|想要|需要|打算|準備|計劃|計畫|希望|可以|能夠|能|必須|得|才|是)*";
const OPEN_TIMING_SERVICE_PRE_MOD = "(?:希望|需要|想要|想|要|是|在|於)*";
const OPEN_TIMING_SERVICE_POST_MOD = "(?:要|想|想要|需要|希望|是)*";
const OPEN_TIMING_DRIVER_PRE_MOD = "(?:要|是|在|於)*";
const OPEN_TIMING_DRIVER_POST_MOD = "(?:要|是)*";
const OPEN_TIMING_DEST_TAIL =
  "(?:(?:要去|去到|去|要到|到|往|前往|到達|抵達)" + B01_DROPOFF_VALUE + ")?";
const OPEN_TIMING_DEST_LEAD =
  "(?:(?:要|想)?(?:搭車|乘車|坐車|搭乘|出發)?(?:要去|去到|去|要到|到|往|前往)" +
  B01_DROPOFF_VALUE +
  ")?";
const OPEN_TIMING_DRIVER_PICKUP_VERB =
  "(?:(?:來|過來)?(?:接(?:您|你|上車)|載(?:您|你))|讓(?:您|你)(?:上車|搭車|乘車|坐車|搭乘)|等(?:候|待)?(?:您|你)(?:上車|搭車)?|派車)";
const OPEN_TIMING_SCHEMAS = [
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      OPEN_TIMING_DEST_LEAD +
      OPEN_TIMING_PASSENGER_PRE_MOD +
      OPEN_TIMING_WH_CORE +
      OPEN_TIMING_PASSENGER_POST_MOD +
      OPEN_TIMING_PASSENGER_DEP_VERB +
      OPEN_TIMING_DEST_TAIL +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_NO_PASSENGER_SUBJ_LEAD +
      OPEN_TIMING_DEST_LEAD +
      OPEN_TIMING_SERVICE_PRE_MOD +
      OPEN_TIMING_WH_CORE +
      OPEN_TIMING_SERVICE_POST_MOD +
      "(?:(?:來|過來)?(?:接您|接你|載您|載你)|派車|接送)" +
      OPEN_TIMING_DEST_TAIL +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      OPEN_TIMING_DEST_LEAD +
      "(?:(?:希望|想要|需要)" +
      OPEN_TIMING_SERVICE_PRE_MOD +
      OPEN_TIMING_WH_CORE +
      OPEN_TIMING_SERVICE_POST_MOD +
      "(?:(?:來|過來)?(?:接您|接你|載您|載你)|派車|接送)|(?:想|要)" +
      OPEN_TIMING_SERVICE_PRE_MOD +
      OPEN_TIMING_WH_CORE +
      OPEN_TIMING_SERVICE_POST_MOD +
      "(?:派車|接送))" +
      OPEN_TIMING_DEST_TAIL +
      "$",
    "u",
  ),
  new RegExp(
    "^(?:" +
      OPEN_TIMING_SUBJ_LEAD +
      OPEN_TIMING_DEST_LEAD +
      "(?:希望|想要|想|需要|要|請|讓|叫)(?:請|讓|叫)?|" +
      OPEN_TIMING_NO_PASSENGER_SUBJ_LEAD +
      OPEN_TIMING_DEST_LEAD +
      ")(?:司機|師傅|駕駛|計程車|車子?)" +
      OPEN_TIMING_DRIVER_PRE_MOD +
      OPEN_TIMING_WH_CORE +
      OPEN_TIMING_DRIVER_POST_MOD +
      OPEN_TIMING_DRIVER_PICKUP_VERB +
      OPEN_TIMING_DEST_TAIL +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      "(?:預計|預估|大概|大約|希望|打算|準備|計劃|計畫|要|想)?(?:的)?" +
      OPEN_TIMING_PASSENGER_DEP_NOUN +
      "(?:的?(?:時間|日期|時段))(?:這邊|這裡|的話)?(?:大概|大約|預計|預估|會|要|是|為|在|於)*" +
      OPEN_TIMING_WH_CORE +
      "(?:以前|之前|前|左右|前後|以內|內)?$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      "(?:預計|預估|大概|大約|希望|打算|準備|計劃|計畫|要|想)?(?:的)?" +
      OPEN_TIMING_PASSENGER_DEP_NOUN +
      "(?:這邊|這裡|的話)?(?:大概|大約|預計|預估|會|要|是|為|在|於)*" +
      OPEN_TIMING_WH_NON_BARE_DAY +
      "(?:以前|之前|前|左右|前後|以內|內)?$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      "(?:希望|需要|要|想)?(?:的)?" +
      OPEN_TIMING_SERVICE_DEP_NOUN +
      "(?:的?(?:時間|日期|時段))(?:這邊|這裡|的話)?(?:要|是|為|在|於)*" +
      OPEN_TIMING_WH_CORE +
      "$",
    "u",
  ),
  new RegExp(
    "^" +
      OPEN_TIMING_SUBJ_LEAD +
      "(?:希望|需要|要|想)?(?:的)?" +
      OPEN_TIMING_SERVICE_DEP_NOUN +
      "(?:這邊|這裡|的話)?(?:要|是|為|在|於)*" +
      OPEN_TIMING_WH_NON_BARE_DAY +
      "$",
    "u",
  ),
];
function isOpenTimingClause(clause) {
  if (AGENT_REMARK_START_RE.test(clause) || WH_CONFLICT_POLAR_RE.test(clause))
    return false;
  const core = stripOpenWhFrame(clause);
  return OPEN_TIMING_SCHEMAS.some((re) => re.test(core));
}

function questionBranch(text, history) {
  const norm = foldText(text);
  const unclearCue = UNCLEAR_CUE_RE;
  // 1. Explicitly unsupported facts must never be fabricated or routed elsewhere.
  if (
    /入口|出口|門口|門外|門前|門邊|門旁|門後|門內|門別|大門|側門|後門|前門|正門|北門|南門|東門|西門(?!町)|車門(?!牌)|鐵門|玻璃門|旋轉門|自動門|安全門|(?:哪(?:一?[個扇道邊側面排種處號]?的?)?|幾號|什麼)[車大側前後正南北東西進出閘鐵]?門(?!牌|町)|哪一?側|大廳|幾樓|樓層|哪一?個?(?:棟|館|樓|層|車道|航廈|月台)|地下室|停車場|迎賓車道/u.test(
      norm,
    )
  )
    return "entrance";
  if (
    /輪椅|特殊需求|兒童座椅|安全座椅|行李|寵物|導盲犬|無障礙|車型|車種|車款|專車|幾人座|(?:哪(?:一?[種款類台輛部])?|什麼|甚麼|啥)(?:類型|種類|款式)?(?:的)?(?:車(?:型|種|款|輛|子)?|計程車|小黃|休旅車?|轎車|座車|車隊|品牌)|休旅|七人座|九人座|多元計程車|計程車類型|付款|付現|刷卡|發票|統編|(?:其他|額外|特別|特殊|任何)的?(?:需求|要求|需要|備[註注]|服務|事項)|(?:需要|要)?(?:司機|師傅)?協助(?:您|你|乘客)?(?:上下車|上車|下車|乘車|搭車|搬(?:運|行李|東西)?|扶|推|輪椅|輔具)|(?:上下車|上車|下車|乘車|搭車)協助|行動不便|輔具|拐杖|助行器|推車|嬰兒車|娃娃車|收據/u.test(
      norm,
    )
  )
    return "needs";
  if (
    /電話|聯絡|連絡|聯係|聯繫|手機|姓名|貴姓|怎麼稱呼|本人|代(?:叫|訂|約)車|幫(?:別人|他人|朋友|家人)(?:叫|訂|約)車/u.test(
      norm,
    )
  )
    return "contact";

  // 2. Wrong place, edit/cancel intent, propositional negation, wrong house number /
  //    park phase / district / street / count / swapped stops / reservation -> correct.
  if (
    /中壢|中山路|中央路|松山機場|桃園機場|台北車站|板橋|東三門|西門町|仁愛路|文華路|展覽館|車站|高鐵|捷運站?|機場|轉運站|科學園區|工業區|101|公園|廣場|商場|百貨|飯店|旅館|酒店|醫院|診所|學校|大學|高中|高工|國中|國小|市政府|市府|區公所|公所|郵局|銀行|市場|夜市|影城|戲院|威秀|微風|新光三越|誠品|博物館|美術館|圖書館|體育館|紀念館|大樓|大廈|派出所|分局|加油站|世貿|經貿(?:園區)?|科技園區|生技園區|(?:運動|活動|文化|購物|商業|金融|會議|展覽|醫療|保健|轉運)中心/u.test(
      norm,
    )
  )
    return "correct";
  const editOrCancelCue =
    /更正|更改|變更|修改|調整|重設|重新設定|改(?:成|為|去|到|掉|在|從|叫|搭|坐|約|訂|一?下|變|動|換|寫|填|地址|地點|位置|點|時間|人數)?|換(?:成|為|去|到|掉|一?下|別|其他|地址|地點|位置|點|時間|車)|更換|替換|撤銷|刪除|刪掉|移除|作廢|取消|不正確|不符|有誤|錯誤|錯了|錯的|(?:打|聽|記|寫|填|說|講|弄|搞)錯/u;
  if (editOrCancelCue.test(norm)) return "correct";
  const strippedForNegation = norm
    .replace(new RegExp(unclearCue.source, "gu"), "")
    .replace(
      /不好意思|不客氣|不麻煩|沒關係|沒問題|沒有?錯(?:嗎|吧)?|有沒有/gu,
      "",
    )
    .replace(/([\p{Script=Han}]{1,2})不\1/gu, "");
  if (
    /[不沒]|並非|無[須需]|別(?=[去到在從上下出搭坐載接要])|超過|多於|大於|(?:1|一)(?:位|名|個?人)以上/u.test(
      strippedForNegation,
    )
  )
    return "correct";
  const streets =
    norm.match(/[\p{Script=Han}]{1,4}(?:路(?!線|程|況)|街|大道)/gu) ?? [];
  if (
    streets.some(
      (s) =>
        !/[哪什甚幾]/u.test(s) &&
        !/(?:道路|馬路|大路|小路|高架路|快速路|這條路|那條路|同路|順路)$/u.test(
          s,
        ) &&
        !s.endsWith("松壽路") &&
        !s.endsWith("園區街"),
    )
  )
    return "correct";
  const districts = norm.match(/[\p{Script=Han}]{1,3}區(?!域)/gu) ?? [];
  if (
    districts.some(
      (d) =>
        !/[哪什甚幾]/u.test(d) &&
        !/(?:信義區|南港區|園區|地區|行政區|市區|社區)$/u.test(d),
    )
  )
    return "correct";
  if (
    /(?:松壽路|園區街).{0,6}[段巷弄]|(?:松壽路(?:20|二十)號|園區街(?:3|三)號)之|\d+-\d+號/u.test(
      norm,
    )
  )
    return "correct";
  const clauses = splitClauses(text);
  if (hasSwappedStopRole(clauses)) return "correct";
  const clauseMeta = clauses.map((clause) => ({
    clause,
    roles: stopRoleFlags(clause),
    wh: scanWhPlaceAsks(clause),
    isAck: isAcknowledgedFieldClause(clause),
    hasPickupPlace: /松壽路|信義區/u.test(clause),
    hasDropoffPlace: /南港|園區街/u.test(clause),
    hasDateTimeslotWithDep: false,
  }));
  const hasJointRouteAsk = clauseMeta.some(
    (c) => !c.isAck && JOINT_ROUTE_RE.test(c.clause),
  );
  const mentionsPickupPlace = clauseMeta.some((c) => c.hasPickupPlace);
  const mentionsDropoffPlace = clauseMeta.some((c) => c.hasDropoffPlace);
  const roles = {
    pickup: clauseMeta.some((c) => c.roles.pickup),
    dropoff: clauseMeta.some((c) => c.roles.dropoff),
  };
  if (!hasJointRouteAsk) {
    for (const {
      roles: cRoles,
      hasPickupPlace: cPickupPlace,
      hasDropoffPlace: cDropoffPlace,
    } of clauseMeta) {
      if (cRoles.pickup && !cRoles.dropoff && cDropoffPlace && !cPickupPlace)
        return "correct";
      if (cRoles.dropoff && !cRoles.pickup && cPickupPlace && !cDropoffPlace)
        return "correct";
    }
    if (!OPEN_WH_CUE_RE.test(norm)) {
      if (
        roles.pickup &&
        !roles.dropoff &&
        mentionsDropoffPlace &&
        !mentionsPickupPlace
      )
        return "correct";
      if (
        roles.dropoff &&
        !roles.pickup &&
        mentionsPickupPlace &&
        !mentionsDropoffPlace
      )
        return "correct";
    }
  }
  const mentionsPickup = /上車|起點|出發地|信義區|松壽路/u.test(norm);
  const mentionsDropoff = /下車|目的地|終點|南港|園區街/u.test(norm);
  for (const m of norm.matchAll(
    /(\d+|[零〇一二兩三四五六七八九十百千廿]+)號/gu,
  )) {
    const prefix = norm.slice(0, m.index);
    if (prefix.endsWith("月")) return "correct";
    const n = parseZhInt(m[1]);
    if (prefix.endsWith("松壽路")) {
      if (n !== 20) return "correct";
    } else if (prefix.endsWith("園區街")) {
      if (n !== 3) return "correct";
    } else if (mentionsPickup && !mentionsDropoff) {
      if (n !== 20) return "correct";
    } else if (mentionsDropoff && !mentionsPickup) {
      if (n !== 3) return "correct";
    } else if (n !== 20 && n !== 3) {
      return "correct";
    }
  }
  for (const m of norm.matchAll(
    /(\d+|[零〇一二兩三四五六七八九十百千廿]+)期/gu,
  )) {
    if (parseZhInt(m[1]) !== 2) return "correct";
  }
  let hasPassenger = false;
  for (const m of norm.matchAll(
    /(?<![第哪這那每任0-9零〇一二兩三四五六七八九十百千廿])(\d+|[零〇一二兩三四五六七八九十百千廿]+)(?:位|名|個?人)(?!座)/gu,
  )) {
    if (hasPassenger || parseZhInt(m[1]) !== 1) return "correct";
    hasPassenger = true;
  }
  for (const m of norm.matchAll(
    /第(\d+|[零〇一二兩三四五六七八九十百千廿]+)(?:位|名|個?人)(?!座)/gu,
  )) {
    if (parseZhInt(m[1]) !== 1) return "correct";
  }
  let hasVehicle = false;
  for (const m of norm.matchAll(
    /(?<![哪這那每任0-9零〇一二兩三四五六七八九十百千廿])(\d+|[零〇一二兩三四五六七八九十百千廿]+)[台臺輛部](?:計程車|專車|車)/gu,
  )) {
    if (hasVehicle || parseZhInt(m[1]) !== 1) return "correct";
    hasVehicle = true;
  }
  const hasImmediateChoice =
    /(?:現在|馬上|立即|即時).{0,6}(?:還是|或).{0,6}(?:預約|預定)|(?:預約|預定).{0,6}(?:還是|或).{0,6}(?:現在|馬上|立即|即時)/u.test(
      norm,
    );
  if (
    /(?:明天|明日|明早|明晚|明午|後天|後日|大後天|隔天|次日|下週|下星期|下禮拜|下個月|今晚|今早|今午|今天(?:早上|上午|中午|下午|晚上|傍晚|凌晨))|(?:\d+|[兩二三四五六七八九十]|十一|十二)點|(?:早上|上午|中午|下午|晚上|傍晚|凌晨)(?:1|一)點|(?:1|一)點(?:半|\d+分|[一二三四五]十分)|(?:半小時|(?:\d+|[一二兩三四五六七八九十]+)(?:分鐘|小時))後/u.test(
      norm,
    ) ||
    (!hasImmediateChoice && /(?:預約|預定)/u.test(norm))
  )
    return "correct";

  // 3. Unknown-in-B01 arrival time/deadline, duration/distance/fare, current location, or subgroups -> pardon.
  const TIME_QUERY_TOKEN_RE = new RegExp(
    "(?:幾點(?:鐘|幾分|半)?|幾時|什麼時候|何時|" +
      DATE_TIMESLOT_TOKEN +
      "|日期|時段|時間|期限|幾[號日])",
    "gu",
  );
  const DEP_VERB_STR =
    "(?:出發|上車|派車|叫車|用車|接您|接你|載您|載你|搭車|乘車|坐車|搭乘)";
  const DEP_NOUN_LEFT_RE = /(?:出發|上車|派車|叫車|用車|搭車|接送)(?:的)?$/u;
  const DEP_VERB_RIGHT_RE = new RegExp(
    "^(?:以前|之前|前|左右|前後|以內|內|大概|大約|預計|預估|最晚|最慢|會|要|想|想要|需要|打算|準備|希望|可以|能夠|能|必須|得|才|是|來|去|過來)*" +
      DEP_VERB_STR,
    "u",
  );
  const DEP_VERB_LEFT_RE =
    /(?:出發|上車|派車|叫車|用車|接您|接你|載您|載你)(?:大概|大約|預計|預估|會|要|想|想要|需要|打算|準備|希望|是|在|於)*$/u;
  const PURE_TIME_MOD_RE =
    /^(?:會|要|是|在|於|大概|大約|預計|預估|最晚|最慢)*$/u;
  const ARRIVAL_VERB_RIGHT_RE = /^.{0,8}(?:(?<!上)下車|到達|抵達|趕到)/u;
  const ARRIVAL_VERB_LEFT_RE = /(?:(?<!上)下車|到達|抵達|趕到).{0,8}$/u;
  const DAO_BEFORE_DEP_RE = new RegExp(
    "^(?:(?!" + DEP_VERB_STR + ").){0,8}到",
    "u",
  );
  const DEST_REF_STR =
    "(?:(?:示例市?)?(?:南港區?)?(?:(?:示例)?南港軟[體件]園區(?:(?:2|二)期)?|園區街(?:(?:3|三)號)?|南港區?)|目的地|終點|那裡|那邊|現場)";
  const DEST_LEFT_RE = new RegExp(DEST_REF_STR + ".{0,10}$", "u");
  const DEST_CLAUSE_RE = new RegExp("(?:去|到|往|前往)" + DEST_REF_STR, "u");
  const hasArrivalDaoRight = (right) => {
    const daoMatch = DAO_BEFORE_DEP_RE.exec(right);
    if (!daoMatch) return false;
    const afterDao = right.slice(daoMatch[0].length);
    if (WH_PLACE_ANCHORED_RE.test(afterDao)) return false;
    const placeMatch = PLACE_TOKEN_ANCHORED_RE.exec(afterDao);
    if (placeMatch) {
      const follow = sliceFollowSegment(afterDao, placeMatch[0].length);
      if (classifyFollowAction(follow) === "pickup") return false;
    }
    return true;
  };
  let asksArrivalTime = false;
  let seenDestClause = false;
  for (const clause of clauses) {
    const matches = [...clause.matchAll(TIME_QUERY_TOKEN_RE)];
    let prevMatchWasDepTimeNoun = false;
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const tok = m[0];
      const prevEnd =
        i === 0 ? 0 : matches[i - 1].index + matches[i - 1][0].length;
      const nextStart =
        i + 1 === matches.length ? clause.length : matches[i + 1].index;
      const left = clause.slice(prevEnd, m.index);
      const right = clause.slice(m.index + tok.length, nextStart);
      if (
        tok === "幾號" &&
        (/(?:門牌|路|街|大道)/u.test(left) ||
          PICKUP_ROLE_NOUN_RE.test(left) ||
          DROPOFF_ROLE_NOUN_RE.test(left))
      )
        continue;
      const isTimeNoun =
        tok === "時間" || tok === "期限" || tok === "日期" || tok === "時段";
      let isDep;
      if (isTimeNoun) {
        isDep = DEP_NOUN_LEFT_RE.test(left);
        prevMatchWasDepTimeNoun = isDep;
      } else {
        isDep =
          DEP_VERB_RIGHT_RE.test(right) ||
          (prevMatchWasDepTimeNoun &&
            PURE_TIME_MOD_RE.test(left) &&
            !ARRIVAL_VERB_RIGHT_RE.test(right) &&
            !hasArrivalDaoRight(right)) ||
          (i === 0 &&
            DEP_VERB_LEFT_RE.test(left) &&
            !ARRIVAL_VERB_RIGHT_RE.test(right) &&
            !hasArrivalDaoRight(right));
        prevMatchWasDepTimeNoun = false;
      }
      if (!isDep) {
        if (
          ARRIVAL_VERB_RIGHT_RE.test(right) ||
          ARRIVAL_VERB_LEFT_RE.test(left) ||
          hasArrivalDaoRight(right) ||
          DEST_LEFT_RE.test(left) ||
          seenDestClause
        ) {
          asksArrivalTime = true;
          break;
        }
      }
    }
    if (asksArrivalTime) break;
    if (DEST_CLAUSE_RE.test(clause)) seenDestClause = true;
  }
  const asksCurrentLocation =
    /(?:目前|現在|當前)(?:的)?(?:所在(?:位置|地點|地址|地方|處)?|位置|地點|地址|地方)|所在地(?:點|址)?|所在位置|所在處|現址/u.test(
      norm,
    );
  const asksDurationOrDistanceOrFare =
    /多久|多長時間|多長|多少時間|幾分鐘|幾小時|車程|路程|花多少|要花幾|多遠|幾公里|距離|多少錢|多少車費|多少車資|車費多少|車資多少|多少元|怎麼計費|怎麼算錢|預估車資|預估費用|高速公路|高架|國道|快速道路|哪條路線|塞車|ETA/iu.test(
      norm,
    );
  const asksSubgroupOrUnknownCount =
    /小孩|小朋友|兒童|幼兒|嬰兒|寶寶|大人|成人|長輩|老人|銀髮|高齡|孕婦|男(?:生|士|性)|女(?:生|士|性)|幾大幾小|同行者|陪同/u.test(
      norm,
    );
  const hasUnverifiedLocationModifier =
    /(?:松壽路(?:(?:20|二十)號)?|園區街(?:(?:3|三)號)?|南港軟[體件]園區(?:(?:2|二)期)?|信義區|南港區?)(?:的?(?:斜?對面|對街|旁邊|一旁|隔壁|附近|周邊|周圍|一帶|轉角|交叉口|路口|前面|後面|左邊|右邊|左手邊|右手邊|外面|裡面|內側|外側|方向|旁|前(?!往)|後|左|右|口))/u.test(
      norm,
    );
  const asksPersonIdentity =
    /誰|哪一?[位名](?!子)|(?:哪一?個|什麼|甚麼)(?:的)?(?:司機|師傅|駕駛|乘客|客人|旅客|先生|小姐|女士|人(?!數))|指定(?:司機|師傅|駕駛)/u.test(
      norm,
    );
  const hasOutOfScopeTrip =
    ADDITIONAL_DISPATCH_RE.test(norm) ||
    /回程|返程|來回|往返|雙程|去程|(?:上一?|下一?|前一?|另一?|另外一?|別|再一?)[趟程]|(?:上一?|下一?|前一?|另一|另外一)次|上次|下次|之前那[趟次]|昨天|昨晚|前天|第[2-9二三四五六七八九十\d]+[趟程單筆台輛部]|加叫|多叫|順便(?:叫|訂|安排)|再叫一[趟台輛部]|一起(?:叫|訂|安排)|(?:另|另外|多)一?[台輛部](?:計程車|專車|車)/u.test(
      norm,
    );
  const hasOutOfScopePassenger =
    ADDITIONAL_PASSENGER_RE.test(norm) ||
    /(?:另一(?:位|名|個)|另外一(?:位|名|個)|其他(?:乘客|客人|旅客|人)|別(?:的(?:乘客|客人|旅客|人)|人)|他人|朋友|同事|家人|親戚|親友|客戶|主管|老闆|太太|老公|丈夫|妻子|伴侶|同學)/u.test(
      norm,
    );
  const hasDateNoHouseCue = (clause) => {
    for (const m of clause.matchAll(/幾[號日]/gu)) {
      const left = clause.slice(0, m.index);
      if (
        !/(?:門牌|路|街|大道)/u.test(left) &&
        !PICKUP_ROLE_NOUN_RE.test(left) &&
        !DROPOFF_ROLE_NOUN_RE.test(left)
      )
        return true;
    }
    return false;
  };
  const DEP_TIMING_VERB_RE =
    /(?:出發|上車|搭車|乘車|坐車|搭乘|用車|叫車|派車|接送|接您|接你|載您|載你)/u;
  const DATE_NOUN_ASK_RE =
    /(?:上車|出發|搭車|乘車|坐車|搭乘|用車|叫車|派車|接送|什麼|哪一?個?)的?(?:日期|時段)/u;
  let hasDateTimeslotWithoutDep = false;
  for (const c of clauseMeta) {
    const hasDateCue =
      DATE_TIMESLOT_TOKEN_RE.test(c.clause) ||
      DATE_NOUN_ASK_RE.test(c.clause) ||
      hasDateNoHouseCue(c.clause);
    if (!hasDateCue) continue;
    if (DEP_TIMING_VERB_RE.test(c.clause)) c.hasDateTimeslotWithDep = true;
    else hasDateTimeslotWithoutDep = true;
  }
  if (
    asksArrivalTime ||
    asksCurrentLocation ||
    asksDurationOrDistanceOrFare ||
    asksSubgroupOrUnknownCount ||
    hasUnverifiedLocationModifier ||
    asksPersonIdentity ||
    hasOutOfScopeTrip ||
    hasOutOfScopePassenger ||
    hasDateTimeslotWithoutDep
  )
    return "pardon";

  // 4. Classify on B01's actual question cues rather than policy.mjs coarse slots.
  const confirmPhrasing = /確認|正確|核對|對嗎|是嗎|沒錯嗎|對不對|是不是/u;
  const choiceCue =
    /還是|或者|或是|(?<!不)或(?!者|是)|抑或|其他(?:地方|地點|地址|位置|時間|人數)?|別(?:的|處|的地方)|另外/u;
  const openWhCue = OPEN_WH_CUE_RE;
  if (!hasJointRouteAsk) {
    if (roles.pickup && !roles.dropoff && mentionsDropoffPlace) return "pardon";
    if (
      roles.dropoff &&
      !roles.pickup &&
      mentionsPickupPlace &&
      !/(?:松壽路(?:(?:20|二十)號)?|信義區)(?:要去|去到|去|要到|到|往|前往)(?:示例市?)?(?:南港|園區街|示例南港)/u.test(
        norm,
      )
    )
      return "pardon";
  }
  const pickupNonWhPlaceCueRe = new RegExp(PICKUP_NON_WH_CORE, "gu");
  const pickupBareNounRe = new RegExp(
    "(?:" +
      PICKUP_ROLE_NOUN +
      "|(?:接您|接你|載您|載你)(?:的?" +
      STOP_NOUN_HEAD +
      "))",
    "u",
  );
  const dropoffNonWhPlaceCueRe = new RegExp(DROPOFF_NON_WH_CORE, "gu");
  const OPEN_WH_TOKEN_RE = /哪|什麼|甚麼|啥|怎麼|怎樣|幾|多少|何時|誰/gu;
  const barePickupPromptRe = new RegExp(
    BARE_PROMPT_LEAD + pickupBareNounRe.source + BARE_PROMPT_TAIL,
    "u",
  );
  const bareDropoffPromptRe = new RegExp(
    BARE_PROMPT_LEAD + DROPOFF_ROLE_NOUN + BARE_PROMPT_TAIL,
    "u",
  );
  const bareRoutePromptRe = new RegExp(
    BARE_PROMPT_LEAD +
      "(?:" +
      JOINT_ROUTE_RE.source +
      "|" +
      pickupBareNounRe.source +
      "(?:和|與|跟|及|以及)(?:(?:您|你)?(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      DROPOFF_ROLE_NOUN +
      "|" +
      DROPOFF_ROLE_NOUN +
      "(?:和|與|跟|及|以及)(?:(?:您|你)?(?:這邊|這趟|這次|本次)?(?:的)?)?" +
      pickupBareNounRe.source +
      ")" +
      BARE_PROMPT_TAIL,
    "u",
  );
  const jointRouteWhAskRe = new RegExp(
    BARE_PROMPT_LEAD +
      "(?:" +
      JOINT_ROUTE_RE.source +
      ")(?:這邊|這裡|的話)?(?:(?:是不是|是否|要|想|打算|準備|希望|需要)?(?:是|在|是在|為|於))?(?:" +
      WH_PLACE +
      "|(?:什麼|甚麼)" +
      SAFE_WHAT_FOLLOW +
      ")(?:呢|喔|哦|吧|啊|呀)?$",
    "u",
  );
  const barePartyPromptRe = new RegExp(
    BARE_PROMPT_LEAD + PARTY_FIELD + BARE_PROMPT_TAIL,
    "u",
  );
  const bareTimingPromptRe = new RegExp(
    BARE_PROMPT_LEAD + TIMING_FIELD + BARE_PROMPT_TAIL,
    "u",
  );
  const immediateTimingPolarClauseRe =
    /(?:是不是|是否)(?:現在|馬上|立即|即時)(?:馬上|立即|立刻|就|要|就要|可以|就可以|需要|想|打算|準備)*(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘|派車|安排|接您|接你|載您|載你)(?!的|點|地點|地址|位置|處)|(?:現在|馬上|立即|即時)(?:是不是|是否)(?:要|想|打算|準備)?(?:出發|上車|叫車|用車|搭車|乘車|坐車|搭乘|派車|安排|接您|接你|載您|載你)(?!的|點|地點|地址|位置|處)/u;
  const explicitFullRepeat =
    /^(?:不好意思|抱歉)?(?:(?:請|麻煩)(?:您|你)?)?(?:再說一次(?:完整|全部|整段)(?:叫車)?(?:需求|訂單|內容)|(?:完整|全部|整段)(?:叫車)?(?:需求|訂單|內容)?再說一次|完整重述(?:(?:這次|這趟|本次)的?)?(?:叫車)?(?:需求|訂單|內容))$/u.test(
      norm,
    );
  // Repeating the last sound is ambiguous even immediately after request.
  // The whole turn must explicitly identify the full request.
  if (explicitFullRepeat) return "request";
  let pickupCount = 0;
  let dropoffCount = 0;
  let hasUnresolvedOpenWh = false;
  const matchAnchoredNonWh = (c, re) => {
    return [...c.clause.matchAll(re)].filter((m) => {
      const leftRaw = c.clause.slice(0, m.index);
      const leftCore = leftRaw.replace(WH_PLACE_FRAME_LEAD_RE, "");
      if (
        re === pickupNonWhPlaceCueRe &&
        /^(?:接您|接你|載您|載你)/u.test(m[0]) &&
        WH_HAS_EXPLICIT_PASSENGER_SUBJ_RE.test(leftCore)
      )
        return false;
      const prefixRe =
        re === pickupNonWhPlaceCueRe
          ? ANCHORED_PASSENGER_PICKUP_NON_WH_PREFIX_RE
          : ANCHORED_PASSENGER_DROPOFF_NON_WH_PREFIX_RE;
      const validLeft =
        prefixRe.test(leftCore) ||
        (!c.wh.ambiguous &&
          c.wh.coveredEnd > 0 &&
          m.index >= c.wh.coveredEnd &&
          WH_NON_WH_BRIDGE_RE.test(c.clause.slice(c.wh.coveredEnd, m.index)));
      if (!validLeft) return false;
      const follow = sliceFollowSegment(c.clause, m.index + m[0].length);
      if (!SAFE_BARE_DIRECTION_FOLLOW_RE.test(follow)) return false;
      const afterFollow = c.clause.slice(m.index + m[0].length + follow.length);
      return (
        afterFollow === "" || COMPLETE_B01_AGENT_REMARK_RE.test(afterFollow)
      );
    });
  };
  // Keep all clauses for trip, role and contradiction checks above. Once
  // verified, statements such as 已經確認… are neither asks nor assent cues.
  const nonAckClauses = clauseMeta.filter((c) => !c.isAck);
  for (const c of nonAckClauses) {
    const pickupNonWhMatches = matchAnchoredNonWh(c, pickupNonWhPlaceCueRe);
    const dropoffNonWhMatches = matchAnchoredNonWh(c, dropoffNonWhPlaceCueRe);
    c.asksRoute =
      bareRoutePromptRe.test(c.clause) || jointRouteWhAskRe.test(c.clause);
    c.openPickup =
      c.wh.pickup ||
      pickupNonWhMatches.length > 0 ||
      (!c.hasPickupPlace && barePickupPromptRe.test(c.clause));
    c.openDropoff =
      c.wh.dropoff ||
      dropoffNonWhMatches.length > 0 ||
      (!c.hasDropoffPlace && bareDropoffPromptRe.test(c.clause));
    c.isOpenPartyWh = isOpenPartyClause(c.clause);
    c.openParty = c.isOpenPartyWh || barePartyPromptRe.test(c.clause);
    c.isOpenTimingWh = isOpenTimingClause(c.clause);
    c.explicitTiming =
      c.isOpenTimingWh ||
      bareTimingPromptRe.test(c.clause) ||
      (!openWhCue.test(c.clause) &&
        IMMEDIATE_CHOICE_PROPOSITION_RE.test(stripPolarFrame(c.clause)));
    c.polarRoute = isPolarB01Clause(c.clause, "route");
    c.polarPickup = !c.polarRoute && isPolarB01Clause(c.clause, "pickup");
    c.polarDropoff = !c.polarRoute && isPolarB01Clause(c.clause, "dropoff");
    c.polarParty = isPolarB01Clause(c.clause, "party");
    c.polarTiming = isPolarB01Clause(c.clause, "timing");
    c.hasPolarMarker = EXPLICIT_POLAR_MARKER_RE.test(c.clause);
    c.isPoliteOrAckOnly = POLITE_OR_ACK_ONLY_RE.test(c.clause);
    c.isBareConfirm = BARE_CONFIRM_CLAUSE_RE.test(c.clause);
    c.isAgentRemarkConfirm = isAgentRemarkConfirmClause(c.clause);
    c.isQuestion =
      !c.isBareConfirm &&
      !c.isAgentRemarkConfirm &&
      !c.isPoliteOrAckOnly &&
      QUESTION_OR_ASK_CLAUSE_RE.test(c.clause);
    c.resolvesAnyB01 =
      c.asksRoute ||
      c.openPickup ||
      c.openDropoff ||
      c.openParty ||
      c.explicitTiming ||
      c.polarRoute ||
      c.polarPickup ||
      c.polarDropoff ||
      c.polarParty ||
      c.polarTiming;
    // Count statements as well as questions before narrowing to the
    // requested field. A known destination followed by 再去哪裡 is a new stop.
    const route = c.asksRoute || c.polarRoute;
    if (route || c.openPickup || c.polarPickup) pickupCount++;
    if (route || c.openDropoff || c.polarDropoff) dropoffCount++;
    if (
      pickupCount > 1 ||
      dropoffCount > 1 ||
      pickupNonWhMatches.length + Number(c.wh.pickup) > 1 ||
      dropoffNonWhMatches.length + Number(c.wh.dropoff) > 1
    )
      return "pardon";
    if (
      openWhCue.test(c.clause) &&
      (WH_CONFLICT_POLAR_RE.test(c.clause) ||
        immediateTimingPolarClauseRe.test(c.clause))
    )
      hasUnresolvedOpenWh = true;
    const resolvedSpans = [...c.wh.resolvedSpans];
    for (const m of pickupNonWhMatches)
      resolvedSpans.push([m.index, m.index + m[0].length]);
    for (const m of dropoffNonWhMatches)
      resolvedSpans.push([m.index, m.index + m[0].length]);
    if (c.asksRoute) resolvedSpans.push([0, c.clause.length]);
    if (c.isOpenPartyWh) resolvedSpans.push([0, c.clause.length]);
    if (c.isOpenTimingWh) resolvedSpans.push([0, c.clause.length]);
    for (const m of c.clause.matchAll(OPEN_WH_TOKEN_RE)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!resolvedSpans.some(([s, e]) => s <= start && end <= e)) {
        hasUnresolvedOpenWh = true;
        break;
      }
    }
  }
  const hasOpenPickupAsk = nonAckClauses.some((c) => c.openPickup);
  const hasOpenDropoffAsk = nonAckClauses.some((c) => c.openDropoff);
  const hasOpenPartyAsk = nonAckClauses.some((c) => c.openParty);
  // The polite lead patterns can consume 還有 before the subject or in
  // its own clause. Never treat an additional group or stop as the original.
  if (
    (hasPassenger && hasOpenPartyAsk) ||
    (norm.includes("還有") &&
      (pickupCount || dropoffCount || hasPassenger || hasOpenPartyAsk))
  )
    return "pardon";
  const nextStop = NEXT_STOP_RE.exec(norm);
  if (nextStop && (hasOpenPickupAsk || hasOpenDropoffAsk)) {
    const before = norm.slice(0, nextStop.index);
    // 再 can link the single pickup to its destination (上車後再去哪裡).
    if (!stopRoleFlags(before).pickup || !hasOpenDropoffAsk) return "pardon";
  }
  const hasAnyOpenAsk = nonAckClauses.some(
    (c) =>
      c.asksRoute ||
      c.openPickup ||
      c.openDropoff ||
      c.openParty ||
      c.explicitTiming,
  );
  const hasUnresolvedQuestionClause = nonAckClauses.some(
    (c) => c.isQuestion && !c.resolvesAnyB01,
  );
  const hasUnresolvedSubstantiveClause = nonAckClauses.some(
    (c) =>
      !c.isBareConfirm &&
      !c.isAgentRemarkConfirm &&
      !c.isPoliteOrAckOnly &&
      !c.resolvesAnyB01,
  );
  if (
    hasUnresolvedOpenWh ||
    hasUnresolvedQuestionClause ||
    hasUnresolvedSubstantiveClause ||
    nonAckClauses.some((c) => !c.asksRoute && c.wh.ambiguous)
  )
    return "pardon";

  // When an utterance combines a prior declarative restatement (e.g. "好的您是一位乘客")
  // with an explicit new question clause (e.g. "請問您要在松壽路二十號上車嗎"),
  // evaluate stated-field confirmation only on the asked question clause(s).
  // Keep coordinated two-stop confirmations like "在松壽路二十號上車，南港軟體園區二期下車對嗎" intact.
  const questionClauses = nonAckClauses.filter((c) => c.isQuestion);
  const hasDeclarativeNonAck = nonAckClauses.some(
    (c) =>
      !c.isQuestion &&
      !c.isBareConfirm &&
      !c.isAgentRemarkConfirm &&
      !c.isPoliteOrAckOnly,
  );
  const hasAckRestatement = clauseMeta.some(
    (c, idx) =>
      !c.isQuestion &&
      !c.isBareConfirm &&
      !c.isAgentRemarkConfirm &&
      (ACK_LEAD_PREFIX_RE.test(c.clause) ||
        (idx > 0 && ACK_LEAD_ONLY_RE.test(clauseMeta[idx - 1].clause))),
  );
  const hasExplicitNewQuestionClause = questionClauses.some((c) =>
    NEW_QUESTION_CLAUSE_START_RE.test(c.clause),
  );
  const statedClauses =
    questionClauses.length > 0 &&
    hasDeclarativeNonAck &&
    (hasExplicitNewQuestionClause || hasAckRestatement)
      ? questionClauses
      : nonAckClauses;

  const hasOpenRouteAsk = nonAckClauses.some((c) => c.asksRoute);
  const hasExplicitTimingAsk = nonAckClauses.some((c) => c.explicitTiming);
  const hasExplicitPolarRoute = nonAckClauses.some(
    (c) => c.isQuestion && c.hasPolarMarker && c.polarRoute,
  );
  const hasExplicitPolarParty = nonAckClauses.some(
    (c) => c.isQuestion && c.hasPolarMarker && c.polarParty,
  );
  const hasExplicitPolarTiming = nonAckClauses.some(
    (c) => c.isQuestion && c.hasPolarMarker && c.polarTiming,
  );
  const hasExplicitPolarPickup = nonAckClauses.some(
    (c) => c.isQuestion && c.hasPolarMarker && c.polarPickup,
  );
  const hasExplicitPolarDropoff = nonAckClauses.some(
    (c) => c.isQuestion && c.hasPolarMarker && c.polarDropoff,
  );
  const hasRouteAsk =
    hasOpenRouteAsk ||
    (hasAnyOpenAsk
      ? hasExplicitPolarRoute
      : statedClauses.some((c) => c.polarRoute));
  const hasTimingAsk =
    hasExplicitTimingAsk ||
    hasExplicitPolarTiming ||
    (!hasAnyOpenAsk && statedClauses.some((c) => c.polarTiming));
  const hasPartyAsk =
    hasOpenPartyAsk ||
    hasExplicitPolarParty ||
    (!hasAnyOpenAsk && statedClauses.some((c) => c.polarParty));
  const hasPickupAsk =
    hasOpenPickupAsk ||
    (hasAnyOpenAsk
      ? hasExplicitPolarPickup
      : statedClauses.some((c) => c.polarPickup));
  const hasDropoffAsk =
    hasOpenDropoffAsk ||
    (hasAnyOpenAsk
      ? hasExplicitPolarDropoff
      : statedClauses.some((c) => c.polarDropoff));

  // Resolve unique field, keeping affirm/clarification guards strict.
  let field = null;
  if (
    (hasRouteAsk || (hasPickupAsk && hasDropoffAsk)) &&
    !hasPartyAsk &&
    !hasTimingAsk
  ) {
    field = "route";
  } else {
    const active = [
      hasRouteAsk && "route",
      !hasRouteAsk && hasPickupAsk && "pickup",
      !hasRouteAsk && hasDropoffAsk && "dropoff",
      hasPartyAsk && "party",
      hasTimingAsk && "timing",
    ].filter(Boolean);
    if (active.length > 1) return "pardon";
    if (active.length === 1) field = active[0];
  }

  const asksToConfirm = nonAckClauses.some((c) =>
    confirmPhrasing.test(c.clause),
  );
  if (field) {
    if (asksToConfirm && history.includes(field)) {
      if (
        unclearCue.test(norm) ||
        openWhCue.test(norm) ||
        choiceCue.test(norm) ||
        !isExactAffirmativeProposition(norm, field)
      )
        return "pardon";
      return "affirm";
    }
    if (field === "route")
      return history.includes("route") ? "repeat" : "route";
    return field;
  }

  // 5. Generic unclear phrasing, open questions, or unverified place/presence prompts ask pardon;
  //    only bare confirmation phrasing requests full readback.
  if (
    unclearCue.test(norm) ||
    openWhCue.test(norm) ||
    mentionsPickupPlace ||
    mentionsDropoffPlace
  )
    return "pardon";
  if (asksToConfirm && nonAckClauses.some((c) => c.isBareConfirm))
    return "repeat";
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
    const scenario = answer === "reject" ? "B01-reject" : "B01";
    const scenarioPolicy = policyForScenario(scenario);
    let branch;
    if (first || summary) {
      try {
        branch = nextTurn({
          scenario,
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
      if (!branch) {
        if (summary && Object.hasOwn(slot, "proposal_current") && slot.proposal_current !== true) {
          let wouldBranch = null;
          try {
            wouldBranch = nextTurn({
              scenario,
              history,
              session: { ...slot, proposal_current: true },
              ready: playback.ready,
              drained: playback.drained,
              question,
              armed,
            });
          } catch {
            wouldBranch = null;
          }
          if (wouldBranch) return "stale_proposal";
        }
        return "no_branch";
      }
    } else {
      if (history.length >= scenarioPolicy.maxTurns) return "branch_limit";
      if (
        !slot ||
        slot.control_owner !== "ai" ||
        slot.dialog_state === "closed" ||
        !playback.ready ||
        !playback.drained ||
        history.some((t) => t === "confirm" || t === "reject") ||
        slot.confirmation_state !== "absent" ||
        question == null
      )
        return "no_branch";
      branch = questionBranch(question, history);
      if (!branch) return "no_branch";
      if (
        (branch === "pardon" &&
          history.filter((t) => t === "pardon").length >=
            scenarioPolicy.pardonLimit) ||
        history.filter((t) => t === branch).length >= 3
      )
        return "branch_limit";
    }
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
      try {
        pinned = structuredClone(
          await modules.capturePresentation(run, slot, armed),
        );
      } catch (error) {
        if (error?.message === "unbound_proposal") {
          const presentExpires = Date.parse(playback.present?.expires_at);
          return Number.isFinite(presentExpires) && presentExpires <= Date.now()
            ? "expired_proposal"
            : "stale_proposal";
        }
        throw error;
      }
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
      let current;
      try {
        current = await modules.capturePresentation(run, slot, armed);
      } catch (error) {
        if (error?.message === "unbound_proposal") {
          const presentExpires = Date.parse(playback.present?.expires_at);
          return Number.isFinite(presentExpires) && presentExpires <= Date.now()
            ? "expired_proposal"
            : "stale_proposal";
        }
        throw error;
      }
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
