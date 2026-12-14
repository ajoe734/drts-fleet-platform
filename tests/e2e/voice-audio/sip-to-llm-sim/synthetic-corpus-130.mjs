/**
 * LLM-authored 130-utterance synthetic Taiwan taxi customer-service speech corpus.
 * Provenance is strictly marked `source_type: "synthetic_llm_authored"`, `synthetic: true`
 * — NEVER mislabeled as `human_consented` or counted toward real human holdout strata.
 */

export const SYNTHETIC_CORPUS_VERSION = "2026-12-13.llm-synthetic.v1";

const PII_FORBIDDEN_RE =
  /(?:\b09\d{8}\b|\b[A-Z][12]\d{8}\b|\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b)/i;

function makeEntries(stratumId, speakerCount, voiceProfiles, specs) {
  return specs.map((spec, idx) => {
    const n = String(idx + 1).padStart(2, "0");
    const speakerNum = String((idx % speakerCount) + 1).padStart(2, "0");
    return Object.freeze({
      utterance_id: `syn_${stratumId}_${n}`,
      stratum_id: stratumId,
      speaker_id: `syn_spk_${stratumId}_${speakerNum}`,
      script_family_id: `syn_fam_${stratumId}_${n}`,
      source_type: "synthetic_llm_authored",
      synthetic: true,
      voice_profile: voiceProfiles[idx % voiceProfiles.length],
      noise_profile:
        idx % 3 === 0
          ? "quiet_indoor"
          : idx % 3 === 1
            ? "street_traffic"
            : "cabin_noise",
      scenario_kind: spec[0],
      text: spec[1],
      ...(spec[2] ? { follow_up_text: spec[2] } : {}),
    });
  });
}

const VOICES_TW = [
  "zh-TW-HsiaoChenNeural",
  "zh-TW-YunJheNeural",
  "zh-TW-HsiaoYuNeural",
];

// Stratum 1: 30 Pure Taiwan Mandarin utterances (>= 6 synthetic speakers)
const CMN_SPECS = [
  ["knowledge", "你好，請問你們預約叫車的取消規定和客服服務時間是什麼？"],
  [
    "booking",
    "你好，我現在要從台北車站東三門叫車去松山機場第二航廈，一位乘客，請先幫我確認地點跟費用規定。",
    "對，沒錯，請幫我送出叫車預約。",
  ],
  ["booking", "我要即時叫一台一般計程車，從板橋車站北二門到亞東醫院大門口，兩個人沒有大件行李。"],
  ["reservation", "我想預約明天早上七點半從新北市政府大門出發到桃園機場第一航廈，兩位乘客兩件大行李。"],
  ["reservation", "請問後天下午三點可以預約六人座無障礙計程車從台大醫院東址到國父紀念館嗎？"],
  ["ambiguous_geo", "我現在在忠孝復興捷運站旁邊的便當店前面，要怎麼選上車點比較好停靠？"],
  ["ambiguous_geo", "我在信義路口和基隆路口交叉口這家咖啡廳對面，等一下車子可以從哪一側上車？"],
  ["ambiguous_geo", "請幫我找台北轉運站一樓出口附近的合法計程車臨停上車位置。"],
  ["change_cancel", "我想幫剛剛那筆預約單改上車時間，往後延三十分鐘，地點不變。"],
  ["change_cancel", "請問如何取消我已經預約好的行程？需要先告訴你哪一筆訂單編號嗎？"],
  ["knowledge", "請問搭乘輪椅上車需要提前多久預約？無障礙車輛有額外規定嗎？"],
  ["knowledge", "攜帶寵物搭車需要裝在寵物籠裡面嗎？還是有專車可以選擇？"],
  ["knowledge", "請問預約成功之後，要怎麼查詢目前是否已經配對到司機？"],
  ["knowledge", "若司機已經抵達上車點但我遲到超過五分鐘，會怎麼計費或取消？"],
  ["knowledge", "你們有提供兒童安全座椅的車輛可以選擇嗎？"],
  ["handoff", "我這筆行程比較複雜，可以直接幫我轉接真人客服專員協助嗎？"],
  ["handoff", "不好意思，系統好像找不到我的位置，請轉人工客服跟線上的專員確認。"],
  ["callback", "如果目前客服線都在忙線中，請先幫我登記回撥通知，改打這支電話或我指定的新號碼。"],
  ["refund", "我前天這筆行程重複扣款了，想申請退款資格檢查與人工送審。"],
  ["customer_case", "我昨天搭車把雨傘遺落在車上，想建立一個遺失物客訴案件追蹤。"],
  ["barge_in", "我想訂今天晚上八點從南港展覽館一號出口到內湖科學園區的車。", "等一下先暫停，剛剛時間說錯了，改成晚上九點半才對。"],
  ["booking", "幫我叫車從中正紀念堂五號出口到永康街入口，一名大人一位小孩。"],
  ["reservation", "明天中午十二點十五分，從大安森林公園二號出口到榮總中正樓前門，需要輪椅空間。"],
  ["ambiguous_geo", "我在新埔捷運站附近大馬路旁的小巷子裡，請先幫我查一下周邊可停靠上車的路口。"],
  ["knowledge", "請問深夜時段叫車的費率加收標準跟日間有什麼不同？"],
  ["knowledge", "電子收據會在行程結束後自動寄出，還是需要向客服申請？"],
  ["change_cancel", "請先幫我查一下我名下最近一筆預約訂單現在的狀態與司機配對進度。"],
  ["booking", "我需要一台車從市政府轉運站南側到北醫急診室門口，越快越好。"],
  ["handoff", "我的企業報帳訂單有問題，想直接請真人專員接手這通電話。"],
  ["customer_case", "剛剛司機在預約時間沒有照指定出口等待，我想先記錄一筆服務反映案件。"],
];

// Stratum 2: 30 Taiwanese-style colloquial/romanized phrasing utterances (>= 6 synthetic speakers)
const NAN_SPECS = [
  ["booking", "你好，我這馬欲叫一台車，對台北車頭東三門到松山機場，拜託先共我算看覓。"],
  ["knowledge", "請問恁預約叫車若欲取消，愛提早偌久講才袂扣錢？"],
  ["ambiguous_geo", "我人站在萬華龍山寺邊仔這間麵擔仔對面，車欲停佇佗位上好？"],
  ["handoff", "拍謝，我台語講較習慣，會使直接幫我轉接會曉講台語的真人客服無？"],
  ["reservation", "明仔載透早八點半，我欲預約一台車對三重菜寮捷運站去林口長庚醫院。"],
  ["change_cancel", "我頂幫才預約彼台車，想欲改做下晡三點再來載，好無？"],
  ["knowledge", "坐輪椅欲坐車愛提早幾點鐘前叫？大台車敢會使坐六個人？"],
  ["booking", "欲叫一台計程車對大稻埕碼頭邊仔轉去板橋火車站，兩個人、兩箱物件。"],
  ["handoff", "手機按來按去攏無回應，緊幫我轉真人共我講較快啦。"],
  ["callback", "若這馬無人通接電話，會使登記等一下回撥給我的親戚無？"],
  ["ambiguous_geo", "我在蘆洲廟口夜市尾這間藥房隔壁，路足狹，車敢駛得入來？"],
  ["customer_case", "頭拄仔下車的時陣袋仔袂記得提走，欲按怎報遺失物？"],
  ["refund", "昨昏那筆車資親像扣兩擺，請幫我查一下有合資格退費無。"],
  ["reservation", "後禮拜一早起九點，欲對新莊體育場大門口載阮阿公去台大醫院看診。"],
  ["change_cancel", "莫取消喔，我干焦是欲問講這馬的司機已經出發袂。"],
  ["knowledge", "半暝十二點後叫車敢會加錢？若提早取消按怎算？"],
  ["booking", "這馬欲對淡水老街金色水岸邊仔坐去紅樹林捷運站，一個人而已。"],
  ["barge_in", "幫我訂暗時七點半對中和景安站到雙和醫院的車。", "等一下等一下，地點毋是景安站，是南勢角站四號出口才對。"],
  ["ambiguous_geo", "我在夜市十字路口這間青草茶店邊仔，遮有分前後門無？"],
  ["knowledge", "帶細漢囡仔欲愛兒童安全椅，這愛事前備註還是直接講著好？"],
  ["booking", "欲叫車對永和頂溪站一號出口去中正紀念堂，一人沒啥行李。"],
  ["handoff", "聽無機器人佇咧講啥，勞煩幫我轉予線上的專員直接講好無？"],
  ["reservation", "明仔載下晡兩點，對土城海山站載去板橋亞東醫院後門。"],
  ["change_cancel", "幫我看一下我頂日仔預約去機場那幫車這馬排佇佗位了。"],
  ["knowledge", "若車已經來到樓腳才臨時共伊講欲取消，按怎算違約金？"],
  ["customer_case", "這馬司機走過頭去對面巷仔矣，會使請專員幫我聯繋伊轉過來無？"],
  ["ambiguous_geo", "我佇咧三重重新橋腳這家修車廠對面，這地址愛報哪一條路？"],
  ["callback", "排隊等待真久囉，我先共你掛掉，等有人的時陣才回撥轉來。"],
  ["booking", "叫一台一般計程車，對樹林火車站前站去輔大醫院急診室邊。"],
  ["knowledge", "請問預約機場接送，行李箱若放兩咖二十八吋的敢裝會落？"],
];

// Stratum 3: 30 Intra-sentential code-switched Mandarin + Taiwanese utterances (>= 6 speakers)
const CODE_SWITCH_SPECS = [
  ["booking", "你好我欲叫車，從信義安和捷運站邊仔這間餐廳，載我直直去南港高鐵站。"],
  ["ambiguous_geo", "我人在西門町六號出口外口那間炸雞店隔壁，想問車子停佇佗位比較不會塞車。"],
  ["reservation", "我想預約明仔載早上十點，從板橋大遠百後門到台北榮總，需要一台無障礙車款。"],
  ["change_cancel", "麻煩幫我查剛才訂的那單，我想改做下晡兩點出發，看有沒有同款的車。"],
  ["handoff", "這個上車點定位一直跳來跳去，拍謝會使幫我直接轉接真人專員處理無？"],
  ["knowledge", "請問帶推車佮長輩出門，這種無障礙計程車愛提早幾天預約才有保障？"],
  ["booking", "我現在欲立刻從內湖美麗華大門口出發，到松山機場，兩人一件隨身包包。"],
  ["barge_in", "幫我準備今晚八點從市政府捷運站去士林夜市的預約單。", "拍謝打斷一下，我欲改去饒河街夜市，不要去士林了。"],
  ["ambiguous_geo", "阮佇中和環球購物中心對面那個公車站牌邊仔等車，司機靠邊停方便嗎？"],
  ["callback", "若是線上專員這馬攏無閒，先幫我登記一個晚一點回撥的單，我再等恁電話。"],
  ["refund", "上次那筆系統重複刷的費用，請問可以直接退還嗎，還是愛等人工審核？"],
  ["customer_case", "我拄才坐的車遺失了一支老花眼鏡在後座，麻煩幫我開立遺失物案件通知司機。"],
  ["change_cancel", "我不要完全取消啦，只要把上車門口改成東側大門就好，這樣來得及嗎？"],
  ["knowledge", "請問你們企業月結預約單的取消規則，敢有跟一般即時叫車無仝款？"],
  ["booking", "從蘆洲線三和國中站一號出口坐到台北橋站，一個人、安靜一點沒關係，這馬就要。"],
  ["reservation", "後天禮拜五暗時六點半，從新店大坪林站附近出發去松山文創園區看展覽。"],
  ["ambiguous_geo", "我在忠孝東路和敦化南路十字路口的轉角藥局邊仔，這邊紅線真多，要去對面載嗎？"],
  ["handoff", "客服系統一直叫我重講一遍，會使改由真人客服直接接手我的查詢無？"],
  ["knowledge", "如果班機誤點導致接機延遲，預約單的等候時間按怎計算會比較安全？"],
  ["booking", "請叫一台四人座計程車，對永康商圈路口直接開到北車西三門，立刻出發。"],
  ["customer_case", "我想反映剛才車內的冷氣不太涼，請幫我記錄一筆客訴建議單就好。"],
  ["callback", "不必再線上排隊了，幫我改約半小時後回撥給我的聯絡人處理就好。"],
  ["reservation", "明天透早六點半要搭最早那班車去桃園高鐵站，從中壢火車站後站過去方便嗎？"],
  ["ambiguous_geo", "我現在站佇三重天台廣場旁邊那條巷口，不知道地圖上的名稱怎麼選比較準。"],
  ["change_cancel", "查一下我昨天預約的機場接送現在什麼狀態，若司機還沒派我欲順便改時間。"],
  ["knowledge", "請問預約寵物友善車輛，小型犬放入提籠裡面還需要加收清潔費用嗎？"],
  ["booking", "這馬馬上要一台車，從行天宮二號出口載去大直典華，兩位成人沒有大型行李。"],
  ["barge_in", "我要預約今天下午五點半從公館圓環到景美醫院的接送。", "等一下先停，剛才忘了講需要備註有老人家助行器，請補進去。"],
  ["refund", "請問已經成立送審的退款申請案件，目前處理到哪個階段了？"],
  ["handoff", "問題比較急，車等一下就要開走了，直接幫我轉人工客服好嗎？"],
];

// Stratum 4: 20 Cross-turn language switching utterances (>= 5 speakers, 2 turns each)
const CROSS_TURN_SPECS = [
  ["knowledge", "請問預約無障礙計程車需要提前多久通知你們系統？", "按呢若臨時改時間，敢來得及換車？"],
  ["booking", "你好，我想從台北車站東三門叫車去松山機場。", "好，資料看起來著矣，就用這台幫我送出。"],
  ["ambiguous_geo", "我在忠孝復興捷運站旁邊的咖啡店門口，系統有找到確切上車點嗎？", "對對對，就轉角紅綠燈邊仔彼個出口。"],
  ["handoff", "這筆訂單的出發時間好像跟網站上看到的不太一樣。", "聽無這到底啥意思，幫我轉接真人專員講較快。"],
  ["reservation", "明天透早七點，我欲對板橋火車站載去長庚醫院。", "沒錯，兩位乘客都需要坐位，請幫我建立預約單。"],
  ["change_cancel", "請問如何修改我昨天訂好的下午機場送機時間？", "按呢改成五點出發就好，原本的取消條件有變無？"],
  ["callback", "我現在還在開會，方便先記錄一筆稍後回撥的需求嗎？", "好，下午三點以後才拍這支電話回撥給我。"],
  ["knowledge", "你們晚間十二點過後叫車的取消規範跟白天相同嗎？", "了解，按呢多謝你共我解說，這馬暫時免訂車。"],
  ["booking", "我這馬欲叫一台車對古亭站五號出口到國父紀念館。", "對，兩位乘客都沒有行李，請安排最近司機出發。"],
  ["customer_case", "我剛剛下車忘記拿走副駕駛座前方的文件袋了。", "著啦，袋仔是黑色的，請幫我記佇遺失物案件裡。"],
  ["refund", "之前有一筆取消太晚被扣的手續費，想確認有沒有符合政策豁免條件。", "按呢請幫我直接轉人工審核，謝囉。"],
  ["barge_in", "我要預約今天晚上八點從市政府去桃園高鐵站。", "拍謝停一下，我改欲去台北車頭就好，免去桃園矣。"],
  ["ambiguous_geo", "我現在在饒河街夜市塔悠路入口這間便利商店前面。", "不是大馬路中央，是靠公園這邊的人行道旁喔。"],
  ["reservation", "後天早起十點半，我想預約從木柵動物園門口到貓空纜車站。", "好的，三位乘客加上一台折疊嬰兒車，確認送出。"],
  ["handoff", "請幫我查詢名下所有還未執行的預約行程。", "真奇怪怎會找不到，直接幫我轉人工專員查較實在。"],
  ["change_cancel", "不好意思，剛才誤按到取消預約，還有辦法幫我查狀態嗎？", "若已經取消就免擱煩惱，改天我擱重訂。"],
  ["knowledge", "請問有提供六人座附設兒童座椅的機場接送選項嗎？", "好，若兩歲囝仔欲坐的安全椅，價格按怎算？"],
  ["booking", "欲叫一台車對淡水捷運站載去北投溫泉博物館大門口。", "正確，就是這條路線，請幫我確定預約送出。"],
  ["customer_case", "我想反映剛才車內駕駛行車速度太快讓人不舒服。", "對，就是半小時前那班車，請幫我記錄客訴編號。"],
  ["callback", "剛剛排隊等待人工接聽太久了，我先掛掉改登記回撥。", "好，改用這組確認過的新聯絡方式等恁回撥。"],
];

// Stratum 5: 20 English brand / landmark / transit mixed utterances (>= 5 speakers)
const EN_MIXED_SPECS = [
  ["booking", "你好，我要從 Taipei 101 門口 Starbucks 旁叫車到 MRT 中山站四號出口。"],
  ["booking", "請幫我從內湖 Costco 大門口叫一台車到 IKEA 內湖店，一位乘客一件貨。"],
  ["reservation", "明天上午九點預約從 Taipei Main Station 東三門到 Taiwan Taoyuan Airport Terminal 2。"],
  ["ambiguous_geo", "我在信義區 7-ELEVEN 旗艦店跟 FamilyMart 中間的廣場路口，車要停哪邊？"],
  ["knowledge", "請問從 HSR Taichung Station 預約無障礙車款，最晚要幾分鐘前送單？"],
  ["handoff", "我的 corporate account 報帳代碼與 McDonald's 集合點一直對不上，幫我轉真人 agent 處理。"],
  ["ambiguous_geo", "我人在 Carrefour 桂林店後門靠近 parking exit 這裡，請問司機方便上車嗎？"],
  ["change_cancel", "把剛剛從 Uni-President Department Store 到 Breeze Xinyi 的預約改延後二十分鐘。"],
  ["booking", "立即叫車：from 台北小巨蛋 MRT Arena Station to Apple Xinyi A13 正門口。"],
  ["knowledge", "請問如果使用 VIP voucher 或 Bank promotion 代碼，取消行程怎麼退款？"],
  ["reservation", "預約後天下午兩點半，從 Grand Hyatt Taipei 大廳到 Songshan Airport VIP entrance。"],
  ["customer_case", "剛剛在 UNIQLO 明曜百貨前下車時把 AirPods 掉在後座，請幫我建立遺失物案件。"],
  ["barge_in", "我要叫車從 MUJI 忠孝旗艦店去 SOGO 復興館。", "Sorry 暫停一下，改成直接去 Breeze Super 復興店地下停車場入口就好。"],
  ["callback", "我現在在 B1 訊號很弱，如果人工 queue 還要等，請幫我登記 callback later。"],
  ["handoff", "我要把剛剛這通 VIP Handoff 排隊取消，先改由真人專員直接回撥我的 backup contact。"],
  ["ambiguous_geo", "我在 MRT Dongmen Station Exit 5 旁的鼎泰豐對面騎樓下，這裡可以上下車嗎？"],
  ["booking", "需要兩件大型行李箱空間的車，從 W Taipei 門口出發到 HSR Nangang Station。"],
  ["change_cancel", "請問我昨天預約去 Mega City 板橋大遠百那張單的 pickup point ref 可以修改嗎？"],
  ["knowledge", "你們支援 Apple Pay 或 line pay 線上付款失敗後的自動 retry capture 嗎？"],
  ["refund", "我在 Sheraton Grand Taipei 取消的那筆預約已經超過期限，可以 submit refund review 嗎？"],
];

export const SYNTHETIC_CORPUS_130 = Object.freeze([
  ...makeEntries("cmn_tw_mandarin", 6, VOICES_TW, CMN_SPECS),
  ...makeEntries("nan_tw_taiwanese", 6, VOICES_TW, NAN_SPECS),
  ...makeEntries("code_switched_intra_sentential", 6, VOICES_TW, CODE_SWITCH_SPECS),
  ...makeEntries("cross_turn_language_switch", 5, VOICES_TW, CROSS_TURN_SPECS),
  ...makeEntries("english_brand_and_place_mixed", 5, VOICES_TW, EN_MIXED_SPECS),
]);

const STRATA_REQUIREMENTS = Object.freeze({
  cmn_tw_mandarin: { minSamples: 30, minSpeakers: 6 },
  nan_tw_taiwanese: { minSamples: 30, minSpeakers: 6 },
  code_switched_intra_sentential: { minSamples: 30, minSpeakers: 6 },
  cross_turn_language_switch: { minSamples: 20, minSpeakers: 5 },
  english_brand_and_place_mixed: { minSamples: 20, minSpeakers: 5 },
});

export function validateSyntheticCorpus130(corpus = SYNTHETIC_CORPUS_130) {
  if (!Array.isArray(corpus) || corpus.length !== 130) {
    return {
      ok: false,
      reason: `expected_130_utterances_got_${Array.isArray(corpus) ? corpus.length : "non_array"}`,
    };
  }
  const seenUtterances = new Set();
  const seenFamilies = new Set();
  const counts = {};
  const speakers = {};

  for (const item of corpus) {
    if (item?.synthetic !== true || item?.source_type !== "synthetic_llm_authored") {
      return { ok: false, reason: `invalid_provenance_${item?.utterance_id}` };
    }
    if (!item.utterance_id || seenUtterances.has(item.utterance_id)) {
      return { ok: false, reason: `duplicate_or_missing_utterance_id_${item?.utterance_id}` };
    }
    seenUtterances.add(item.utterance_id);
    if (!item.script_family_id || seenFamilies.has(item.script_family_id)) {
      return { ok: false, reason: `duplicate_or_missing_family_${item?.script_family_id}` };
    }
    seenFamilies.add(item.script_family_id);
    const fullText = [item.text || "", item.follow_up_text || ""].join(" ").trim();
    if (!fullText || PII_FORBIDDEN_RE.test(fullText)) {
      return { ok: false, reason: `empty_or_pii_text_${item.utterance_id}` };
    }
    counts[item.stratum_id] = (counts[item.stratum_id] || 0) + 1;
    if (!speakers[item.stratum_id]) speakers[item.stratum_id] = new Set();
    speakers[item.stratum_id].add(item.speaker_id);
  }

  for (const [stratum, req] of Object.entries(STRATA_REQUIREMENTS)) {
    const c = counts[stratum] || 0;
    const s = speakers[stratum]?.size || 0;
    if (c < req.minSamples || s < req.minSpeakers) {
      return { ok: false, reason: `stratum_${stratum}_unmet_count=${c}_speakers=${s}` };
    }
  }
  return {
    ok: true,
    total: corpus.length,
    counts,
    distinct_speakers: Object.fromEntries(
      Object.entries(speakers).map(([k, v]) => [k, v.size]),
    ),
  };
}
