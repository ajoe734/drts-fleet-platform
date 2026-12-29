# 來電語音觸發

`VOICE-E2E-86-RUN-001-DEV-7` 為 16 個只有系統事件、沒有來電語音的案例，以及獨立的 `d2_api_timeout_fault_variant`，補上可追溯的來電語音與播放時機。

- [`audio-triggers.mjs`](./audio-triggers.mjs)：每案每個角色用哪一句、來源、用途、雜湊、授權，以及缺什麼。
- [`trigger-execution.mjs`](./trigger-execution.mjs)：依同一通電話的觀測逐句播放、掛斷或放行一次回覆遺失，事後讀回結果。
- [`trigger-audio/`](./trigger-audio/manifest.json)：本模組自行合成的 10 段錄音。

原案例、步驟、驗收分母（86 案、77 個 D2、R04 為 D1）、原探針與權限都沒有修改。這裡的結果一律是 `formal_status: "not_run"`。**觸發完成不代表案例通過。**

## 目前狀態

以 `origin/dev` 的 `b31d3cb8eb` 加入 H11 素材後核對，2026-12-29。這是當時有效清單的結果，不是固定規則。哪些案例可播放由 `prepare` 依清單逐次決定，補上合格錄音後不必改程式。

| 項目                           | 數量 | 說明                                                        |
| ------------------------------ | ---: | ----------------------------------------------------------- |
| 錄音齊全的案例                 |    8 | A01、A02、A04、A05、H06、H07、H11、R01，共 11 句            |
| 有一句以上聽不懂或缺錄音的案例 |    5 | H09、R03、R06、R09、S05，不撥號                             |
| 等待人工核准語句的案例         |    3 | C07、G08、G11，不撥號                                       |
| 獨立變體                       |    1 | API 逾時，叫車要求那句聽不懂，不撥號，只能隔離實測          |
| 正式 provider 實際播放         |    0 | 本卡不得使用真 provider 或付費                              |
| 隔離實撥                       |    8 | 2026-12-27 的舊版本，不含 H06、H07，見[隔離實撥](#隔離實撥) |

H06、H07 使用的 H08 與 H05 錄音已由 [#4815](https://github.com/ajoe734/drts-fleet-platform/pull/4815) 換成聽得懂的版本。「可播放」只表示語音能送出。兩案的轉接競態與復原仍是 `not_run`。

## 接線方式

由 COMPOSE 的共用入口呼叫。本模組沒有自己的入口，也沒有改動 COMPOSE 或素材庫。

```js
const library = await loadTriggers({ candidateSha });
const plan = await library.prepare("VA-R09"); // 或 TIMEOUT_VARIANT

const ua = createUaCaller({
  directory,
  playbackAssets: library.playbackAssets,
  assetRoot, // 素材位置是絕對網址，assetRoot 不影響
  clock,
  onFrame: (frame) => line.observeUa(frame),
});
const line = createCallSource({
  caseId: plan.reference_case_id,
  callId,
  hashId,
  clock,
  ua,
  selectTurn, // 回 `${案號}/${角色}`，例如 "VA-H06/withdrawHandoff"
  readReceipt,
  readPendingBooking, // R09 的獨立資料庫讀回
});
const run = createTriggerRun({
  plan,
  callIdHash: line.callIdHash,
  source: line.source,
  send: line.send,
  clock,
  timeoutMs,
  signal,
  observations, // 見下節，沒有就不必傳
  hangupBasis: HANGUP_BASES.COMMITTED, // 只有 R09 需要
  hashId,
});
const result = await run.done;
const plays = countPlays(result, line.diagnostics().played);
const audit = await auditOutcome({ result, hashId, clock, timeoutMs, readers });
```

- **計畫有缺件就不撥號**。`result.reason` 為 `missing_material` 或 `missing_observation`，`gaps` 列出案號、角色與原因。
- **播放數以 UA 回報為準**。`countPlays` 對照 UA 的 `played` 紀錄，指令已送出但沒播完不算。
- **`transportOnly: true` 只給隔離測試**。它放行辨識器聽不懂的錄音，計畫與結果會保留 `transport_only: true`。正式 provider 不得使用。
- **C07、G08、G11 的錄音在載入時登記**。核准檔須在 `loadTriggers` 之前備妥，一併傳入 `grantCases`（核准的完整案號清單）與 `grantedClips`。只有核准仍有效、文字與檔案都相符的錄音會進入 `playbackAssets`，每次讀取這份清單都重新查核。同一句給兩份錄音，或沿用素材庫與其他角色的錄音，`loadTriggers` 直接丟出 `trigger_manifest_invalid`。UA 建立後不會再查核，因此應在撥號前才讀取 `playbackAssets`。
- **R09 的 `selectTurn` 不必處理確認句**。確認句由 `proposal_presented` 與回讀播完決定，與提案雜湊綁定。

### 何時播放下一句

| 條件           | 判定                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 第一句         | 同一通已觀測到 `session_ready`                                                                                                   |
| 一般回應       | assistant 說完，`selectTurn` 對同一角色作答，且要求的先前事件依序都已發生                                                        |
| 確認句         | assistant 把**這一筆**提案唸完、提案仍開放、未到期、是最新版本與播放代次，而且沒有回答過。一筆提案只回答一次                     |
| 停止並列出原因 | 聽到意料外的回讀或問句、提案過期、代次不符、同一地點再問第二次、通話中斷、來源錯誤、逾時、取消。過期的觀測、別通電話的觀測不推進 |

`timeline.mjs` 看不到的六種狀況由執行環境提供，不從語音內容推測：`proposal_expiry_staged`、`provider_disconnected`、`session_reconnected`、`snapshot_loaded`、`grant_expired`、`geo_candidates_expired`。介面為 `{ provides, subscribe({ event, error }) }`。每筆須帶同通的 `callIdHash` 與 `atMs`，到期須指明提案，重連與快照的 `generation` 須是斷線那代加一，還沒斷線就收到的一律拒收。每次新的斷線都從頭要求重連與快照，重播的舊斷線不算。案例需要卻沒有宣告提供時，不撥號。

`atMs` 須是事件**發生**的時間，不是送達的時間，並與執行用的 `clock` 同一基準。觀測可以晚到或一次送來，下列規則只比對發生時間，同一毫秒視為依序：

- 負值、還沒到的時間，或早於來電者上一句，以 `non_monotonic_clock` 拒收。斷線、重連、快照三者另不得早於其中最後一筆已接受的觀測。拒收不改變代次、已記錄的觀測與時間界線。
- 被拒收的若是更新一代的斷線，而且不早於目前這條連線的開始，代表這條連線當時已經中斷。先前的復原不能再用，該次執行以 `non_monotonic_clock` 結束。
- 斷線後到重連前開始的問句或回讀都不算，重連後要重新聽到。
- 其他有先後要求的觀測，例如 S05 的「操作已受理、授權已到期」，發生時間也必須符合該順序。

## 逐案來源

「聽辨」為兩個辨識器在 11 個播放位置中聽對的次數（Paraformer／SenseVoice），各至少 8 次才可交給 provider，「—」表示沒有錄音可量。素材庫錄音的雜湊取自素材庫清單，次數記在[本模組清單](./trigger-audio/manifest.json)的 `corpus_listening`，以 PCMU 雜湊對應。換上沒有量過的錄音時，該角色回報 `clip_not_measured`，整案不撥號。

| 案例         | 角色（依播放順序）         | 來源與用途                              |     聽辨     | 播放條件                     | 現況                     |
| ------------ | -------------------------- | --------------------------------------- | :----------: | ---------------------------- | ------------------------ |
| C07          | `first`、`followUp`        | 準備器核准的語句                        |      —       | 接通、對應問句               | `authorization_required` |
| H06          | `requestHandoff`           | H08 第 1 句，要求真人                   |    10／11    | 接通                         | 可播放                   |
|              | `withdrawHandoff`          | H05 第 1 句，只取「撤回排隊」用途       |    11／11    | 已要求轉接、問句             | 可播放                   |
| H07          | `requestHandoff`           | H08 第 1 句                             |    10／11    | 接通                         | 可播放                   |
| H09          | `request`、`confirm`       | B01 第 1、2 句，建立並確認同一筆        | 0／0、11／11 | 接通、回讀播完               | `request` 聽不懂         |
|              | `requestHandoff`           | H08 第 1 句                             |    10／11    | 操作已受理、問句             | 可播放                   |
| H11          | `requestHandoff`           | H08 第 1 句                             |    10／11    | 接通                         | 可播放                   |
|              | `requestCallback`          | H10 第 1 句，原號回撥                   |    8／11     | 已要求轉接、問句             | 可播放                   |
|              | `confirmCallback`          | C05 第 1 句，確認回撥提案               |    11／11    | 回讀播完                     | 可播放                   |
| G08          | `first`、`followUp`        | 準備器核准的語句                        |      —       | 接通、地點候選已過期且有問句 | `authorization_required` |
| G11          | `first`、`followUp`        | 準備器核准的語句                        |      —       | 接通、對應問句               | `authorization_required` |
| R01          | `toolRequest`              | A05 的句子，讓模型送出兩個唯讀工具      |    11／11    | 接通                         | 可播放                   |
| R03          | `main`                     | `synthetic-audio.mjs`，一句要求兩個工具 |      —       | 接通                         | `clip_missing`           |
| R06          | `requestFirst`             | `synthetic-audio.mjs`，第一筆預約       |      —       | 接通                         | `clip_missing`           |
|              | `clarifyLocation`          | 同上，回答地點澄清，不算確認            |    11／11    | 地點問句，每筆至多一次       | 可播放                   |
|              | `confirmFirst`             | 同上，確認第一筆                        |    11／11    | 第一筆回讀播完               | 可播放                   |
|              | `requestSecond`            | 同上，第二筆預約                        |      —       | 第一筆收據已提交             | `clip_missing`           |
|              | `confirmSecondExpired`     | 同上，對已到期的第二筆作答              |    11／11    | 第二筆回讀播完且已安排到期   | 可播放                   |
|              | `resumeAfterReconnect`     | 同上，重連後要求重建提案                |    11／11    | 依序斷線、重連、載入快照     | 可播放                   |
|              | `confirmSecondRevalidated` | 同上，確認重建後的新提案                |    11／11    | 重連後的新提案回讀播完       | 可播放                   |
| R09          | `request`、`confirm`       | B01 第 1、2 句                          | 0／0、11／11 | 接通、回讀播完               | `request` 聽不懂         |
| A01          | `main`                     | `synthetic-audio.mjs`                   |    11／11    | 接通                         | 可播放                   |
| A02          | `main`                     | 同上                                    |    11／11    | 接通                         | 可播放                   |
| A04          | `main`                     | 同上                                    |    11／11    | 接通                         | 可播放                   |
| A05          | `main`                     | 同上                                    |    11／11    | 接通                         | 可播放                   |
| S05          | `request`、`confirm`       | B01 第 1、2 句                          | 0／0、11／11 | 接通、回讀播完               | `request` 聽不懂         |
|              | `newCommand`               | B04 第 1 句，授權到期後的新取消要求     |    11／11    | 操作已受理、授權已到期、問句 | 可播放                   |
| API 逾時變體 | `request`、`confirm`       | B01 第 1、2 句                          | 0／0、11／11 | 接通、回讀播完               | `request` 聽不懂         |

「可播放」是單一角色的現況。一案只要有一個角色不可播放，整案就不撥號。

R06 的兩句確認文字相同，但各有自己的錄音與角色。同一份 PCMU 登記給兩個角色會使清單無效，所以第一筆的確認不能當成第二筆的確認。

### 借用素材庫的錄音

以下錄音都在 `tests/fixtures/voice-audio-e2e/seeds/`，角色只引用，沒有複製檔案。聽辨為 Paraformer／SenseVoice。

| 來源             | 檔名                          | 引擎與人聲 | 包數 |  聽辨  | WAV SHA-256 | PCMU SHA-256 | 使用的角色                          |
| ---------------- | ----------------------------- | ---------- | ---: | :----: | ----------- | ------------ | ----------------------------------- |
| H08 `utt_h08_01` | `h08-request-handoff-kokoro`  | Kokoro 68  |  225 | 10／11 | `047fbe4f…` | `30f823c4…`  | H06、H07、H09、H11 `requestHandoff` |
| H05 `utt_h05_01` | `h05-withdraw-handoff-kokoro` | Kokoro 68  |  309 | 11／11 | `81d8421c…` | `eaaf61d0…`  | H06 `withdrawHandoff`               |
| C05 `utt_c05_01` | `c05-confirm-kokoro`          | Kokoro 90  |   62 | 11／11 | `e267c102…` | `d1ced630…`  | H11 `confirmCallback`               |
| B04 `utt_b04_01` | `b04-cancel-kokoro`           | Kokoro 29  |  251 | 11／11 | `d3ce8168…` | `980f3941…`  | S05 `newCommand`                    |
| B01 `utt_b01_02` | `b01-confirm-kokoro`          | Kokoro 68  |   83 | 11／11 | `6b2ea354…` | `d4bae49f…`  | H09、R09、S05、逾時變體 `confirm`   |
| B01 `utt_b01_01` | `b01-instant-booking`         | eSpeak     |  611 |  0／0  | `b260a403…` | `10128cfc…`  | H09、R09、S05、逾時變體 `request`   |

前五段的逐格量測見 [DEV-2 替換紀錄](./execution.md#換上的-13-段)。H08 有一個位置把「補充」聽成「不充」，其餘 10 格整句相同。

### 本模組的錄音

授權 `internal_repo_synthetic_test_only_no_pii`，文字來自 `synthetic-audio.mjs` 的 `2026-12-12.synthetic.v1`。引擎為 sherpa-onnx 2.0.4 與 kokoro-multi-lang-v1_1，格式為 `voice-audio-box-pcmu-v1`（PCMU、8 kHz、單聲道、每包 20 ms、160 bytes）。除 H10 之外，兩個辨識器都是 11／11。

| 檔名                             | 角色                           | 人聲 | 包數 | WAV SHA-256 | PCMU SHA-256 |
| -------------------------------- | ------------------------------ | ---: | ---: | ----------- | ------------ |
| `a01`                            | A01 `main`                     |    3 |  171 | `82b91775…` | `7da69ff3…`  |
| `a02`                            | A02 `main`                     |   68 |  243 | `602ade95…` | `28959cd2…`  |
| `a04`                            | A04 `main`                     |    3 |  286 | `1378182d…` | `fa4a9b62…`  |
| `a05`                            | A05 `main`、R01 `toolRequest`  |    3 |  266 | `fd1151ec…` | `50426615…`  |
| `r06-clarify-location`           | R06 `clarifyLocation`          |   68 |   65 | `ea78fee7…` | `53335514…`  |
| `r06-confirm-first`              | R06 `confirmFirst`             |   68 |   53 | `99907f2c…` | `1d99479e…`  |
| `r06-confirm-second-expired`     | R06 `confirmSecondExpired`     |   68 |   52 | `da8cfd82…` | `b22bfdc1…`  |
| `r06-confirm-second-revalidated` | R06 `confirmSecondRevalidated` |   68 |   66 | `cf662318…` | `8a9a6699…`  |
| `r06-resume-after-reconnect`     | R06 `resumeAfterReconnect`     |   68 |   82 | `a57baa08…` | `4211e27f…`  |
| `h10-callback`                   | H11 `requestCallback`          |   90 |  266 | `c595318c…` | `fe5cfd0c…`  |

H11 的第二句只登記在 trigger-audio。取原案例 VA-H10 的來電者語句 `utt_h10_01` 第 [12,36) 個碼點，去掉舞台註記後綁定繁體原文雜湊。`simplified_pause` 以簡體合成並在「回撥我」後停頓，另記合成輸入雜湊。前後各補 0 到 1000 ms 靜音，每次增加 100 ms。Paraformer 逐字命中 8/11，SenseVoice 11/11，三次將「支」寫成「只」都算錯。素材齊全仍須通過同通觀測與執行授權檢查。

完整雜湊在[清單](./trigger-audio/manifest.json)。`script` 為 `simplified` 的錄音以同一句話的簡體字合成，因為合成器的字典只有繁體單字，遇到多音字會讀錯。`simplified_with_pause` 另在「上車」後停頓一次，字詞不變，否則「上車地點」的「地」會讀成「ㄉㄜ˙」。

### 還錄不出來的句子

沿用[既有判準](./execution.md)，同音字算錯，沒有放寬。卡住的都是同音字。2026-12-27 先用 Paraformer 篩選，下表的人聲沒有一個寫對過該詞，加停頓也只修好「航廈」，所以沒有試完全部 100 個國語人聲。

| 句子                | 試過的人聲 | 辨識器寫成                                 |
| ------------------- | ---------: | ------------------------------------------ |
| R03 `main`          |         25 | 「計程車」寫成「繼承車」                   |
| R06 `requestFirst`  |         26 | 「松山機場」寫成「嵩山機場」               |
| R06 `requestSecond` |         26 | 「再訂」寫成「再定」、「航廈」寫成「行下」 |

B01 第 1 句由素材庫維護，卡在「示例」與「市立」同音。2026-12-29 的[對帳結果](./speech-eligibility.md#2026-12-29-對帳)仍是缺口，試過的 10 段新合成都不合格。

各案不能撥號的原因：

| 案例                        | 缺的角色                        | 原因                                                                                                             |
| --------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| H09、R09、S05、API 逾時變體 | `request`                       | 有錄音，但兩個辨識器都是 0／11，`clip_not_recognisable`                                                          |
| R03                         | `main`                          | 沒有合格錄音，`clip_missing`                                                                                     |
| R06                         | `requestFirst`、`requestSecond` | 兩句都沒有合格錄音，`clip_missing`                                                                               |
| C07、G08、G11               | `first`、`followUp`             | 沒有準備器的核准，`authorization_required`。核准後還須有量過的錄音，否則是 `clip_missing` 或 `clip_not_measured` |

## R09：掛斷

掛斷有兩種依據，執行時必須指定一種，結果不能互相代替。

| `hangupBasis`           | 掛斷前必須成立                                                                                               | 目前結果                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `accepted_pending`      | 同通、同 session、同提案、同操作。確認回覆為 `pending`。獨立資料庫讀回同一筆命令、提案已聽完且開放、尚無訂單 | **未通過**。一般叫車走不到這個狀態          |
| `committed_unannounced` | 同上，但收據已提交，且 Worker 還沒收到回覆，所以乘客不可能聽到結果                                           | 隔離實撥成立，另列，不算 `accepted_pending` |

一般叫車的 `respond_to_confirmation` 在同一筆交易寫入訂單與收據後才回覆，不會回 `pending`。`pending` 只來自換車失敗後結果未明的情況（[`voice-domain-tool-ports.ts`](../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts) 的 `uncertainFailure`），那不是 R09 的叫車。因此本模組不等待、也不偽造 `pending`：指定 `accepted_pending` 時收到已提交的回覆，結束原因是 `operation_already_committed`，不送出掛斷。原案例第 1 步寫的是「命令已 durable accepted」，已提交但未播報是否滿足它，由正式驗收判定。

`call-source.mjs` 的 R09 掛斷原本只看工具回覆。現在 `pending` 路徑另須 `readPendingBooking` 讀回相符，否則不掛斷。

掛斷後 `auditOutcome` 分項讀回。沒有讀取函式的項目列為 `missing`，不算通過。

| 檢查                   | 讀回                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `bye`、`not_announced` | 同通 BYE 及時間。從確認到 BYE 之間 assistant 沒有開口                                              |
| `operation_settled`    | 同一提案與操作的收據成功且有訂單。讀回缺少提案或操作編號時記為 `violated`                          |
| `call_ended`           | `voice.call_leg` 中這位來電者的線路已結束。產品對一般掛斷會保留 `voice.session`，session 狀態另記  |
| `same_order_on_replay` | 重送同一確認，回到同一張訂單                                                                       |
| `one_effect`           | 訂單、收據、確認、派遣各只多一筆                                                                   |
| `media_stopped`        | 原始封包中兩個方向在 BYE 後都停止。`rtp/pbx-capture.mjs` 的 `readCall` 會略去 BYE 後的封包，不能用 |
| `recording_archived`   | 同一通的錄音已封存                                                                                 |
| `follow_up_saved`      | 同一操作的通知與稽核工作已保存                                                                     |

## API 逾時變體

沿用 `faults/isolated` 的 `api_timeout`，不新增故障。API 已提交而回覆還扣著時，先呼叫 `run.authorizeReplyLoss(row)`，只有以下都成立才放行丟棄：

- 第二句已播完，而且這次還沒有放行過。
- 資料庫讀回的 session、提案、操作都屬於這一通。
- 收據成功、確認已使用、訂單存在。
- 收據、確認與稽核三列由同一筆交易寫入，且訂單在該交易開始後才建立。訂單自己的 `xmin` 不能用，因為派遣隨後會改寫它。

之後必須依序觀測到回覆遺失、狀態查詢、同一張收據。期間若準備新提案或回答別的提案，結束原因是 `second_effect_attempted`。R04 本身仍是 D1，變體獨立記錄。

## 隔離實撥

真 PJSUA2、固定版 Asterisk 22.12.0、編譯後的 Worker 與 API、PostgreSQL 都在只有 loopback 的容器內。provider 是 `faults/isolated` 的替身，以音訊位元組認出 B01 的兩句，**不證明任何模型聽得懂**。通話、故障、帳本與判定全部沿用 `faults/isolated/run.mjs`，只把播放與掛斷改由本模組決定。

最後一輪的程式為 `fc78f58fd5d5d8fa65e3b788132427199e9b4bac`，PBX 封裝 SHA-256 `a3795d4d…`，Node.js 22.23.2，2026-12-27 在開發 VM。兩次退修後都沒有重撥：改動只涉及授權錄音的登記、外部觀測的代次與時間，以及缺編號的讀回。下列 8 通沒有外部觀測，也沒有要求先前事件的角色。17 列在沒有核准檔時的計畫與播放清單，修正前後逐位元組相同。

這 8 通早於素材替換，B01 確認句用的是舊的 `b01-confirm`。之後沒有以新錄音重撥，H06、H07 也從未實撥。

| 通話                    | 要求／實際播放 | 結果                                                                                                                                                                        |
| ----------------------- | :------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R09，已提交未播報       |      2／2      | 三輪都送出掛斷。BYE 晚 14 至 20 ms，assistant 在此前 3.5 秒已停。重送回到同一張訂單，各項只多一筆。後兩輪另讀到來電線路已結束，通知、稽核與派遣工作已保存。錄音封存沒有讀回 |
| R09，指定 `pending`     |      2／2      | 三輪都因 `operation_already_committed` 停止，沒有掛斷。後兩輪讀回顯示收據、確認與稽核是同一筆交易。**此子情境未通過**                                                       |
| API 逾時變體            |      2／2      | 後兩輪成立。回覆遺失後查詢狀態，得到提交前已存在的同一張收據。重送同單，各項只多一筆，故障帳本與正式判定通過。第一輪見下文                                                  |
| A01、A02、A04、A05、R01 |    各 1／1     | 錄音送達 PBX。替身不認得這幾句，assistant 沒有出聲，整通因 `rtp_pbx_to_ua_empty` **不通過**，只證明素材可由 UA 播放                                                         |

- **封包**：所有通話的來電方向都是 PT 0、每包 160 bytes、時間戳每包加 160、序號連續。每段錄音完整依序出現，解碼後的聲音完全相同。A01 與 A05 逐位元組比對，差異只有 UA 把負零（`0x7F`）寫成正零（`0xFF`）。
- **掛斷後**：擷取程序在 BYE 後繼續執行 1.3 至 30.6 秒，兩個方向都沒有封包。
- **第一輪的兩個錯誤**：逾時變體以訂單的 `xmin` 判斷同一交易，但派遣已改寫訂單，因此沒有放行回覆遺失。掛斷後以 `voice.session` 是否關閉判斷通話結束，但產品會保留 session。兩者都是本模組的判法錯誤，已依上兩節修正，不是產品缺陷。

## 沒有執行的探針

語音只能啟動通話。以下探針維持 `not_run`，計畫的 `probes` 逐一列出：

- **工具線路與順序**：C07 三種 JSON 參數、R01 兩段參數串流與排程、R03 平行呼叫與亂序回覆、A02 結構雜湊比對。
- **轉接競態與復原**：H06 兩個競態、H07 ACT 失敗與復原、H09 三種遲到事件、H11 回撥競態。
- **地點候選**：G08 到期與選用舊候選、G11 兩個工作與跨工作選用。
- **斷線與授權**：R06 斷線與新連線代次、S05 授權到期、新命令與舊操作。
- **呼叫路徑與設定**：A01 呼叫路徑與禁用路由、A04 正式入口與缺設定、A05 呼叫鏈稽核。
- **掛斷與逾時**：R09 收斂稽核、R04 的 `response_drop_after_db_commit` 與對帳。隔離結果見上節，正式 D2 未執行。

## 交回共用入口的事項

1. 用 `library.playbackAssets` 建立 UA，並以 `createTriggerRun` 取代 `executeCase` 執行這 17 列。其他 70 案不變。
2. `selectTurn` 對本模組的案例回 `案號/角色`。每案可用的值為 `TRIGGER_ROWS[案號].roles[].key`。
3. 提供六種外部觀測中各案需要的項目，缺少時該案保持未執行。
4. R09 至少執行 `committed_unannounced`，並補上錄音封存的讀回。`accepted_pending` 列為未通過，附上本文件的原因。
5. C07、G08、G11 取得準備器核准後，在 `loadTriggers` 時用 `grantedClips` 交入核准語句的錄音，再從 `playbackAssets` 建立 UA。本模組自行呼叫 `readPreparedGrant` 查核，不接受呼叫端宣稱已核准。

## 驗收對照

### DEV-11：H06、H07 與缺件核對

base 為 `origin/dev` 的 `29210c3f6d90b977a9f3197e8aa894fc87cc1b8a`，2026-12-29 在開發 VM 離線執行，Node.js 22.23.2。只改兩個測試檔與本文件，沒有改模組、錄音、案例或驗收分母。

測試用預設選材條件、空授權與正式錄音，經 `createTriggerRun`、`createCallSource` 與 `createUaCaller` 送出指令。離線觀察器載入真正的 `ua_caller.py` 讀檔並核對雜湊，只以空殼代替 PJSUA2。通話事件是替身，沒有 SIP、聲音播放或 provider，不能當作 D2 live 或 D3。

| 驗收項         | 測試內容                                                                                                                                               | base 重現 → 修正後                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| 17 列選材      | 直接讀兩份清單算出每列的缺件，再與計畫比對                                                                                                             | 文件把 H06、H07 列為等 #4815，實際已可播放 → 7 案 8 句可播放，6 案、3 案與變體不撥號       |
| 送出的指令     | 核對角色、順序、檔案路徑、雜湊與 PCMU 長度                                                                                                             | 舊測試以 `transportOnly` 走過 H06、H07，沒有經過 UA，也沒有讀檔 → 8 個指令都是清單上的檔案 |
| H06 第二句     | 同一通的轉接請求與相符問句缺一不可。反例有別通、別的 session、別筆轉接、轉接被拒、席位早於轉接請求、缺事件、問句不符、問句已過、通話結束與接通前的招呼 | 轉接被拒仍算數時，舊測試 61／61 通過 → 反例都只播第一句                                    |
| 缺件與新增     | 拿掉 H06 第二句的錄音或量測後不撥號。假設缺的句子日後都有合格錄音，等核准的三案以外全部自動變為可播放                                                  | 拿掉 H06、H07 的量測，舊測試 61／61 通過 → 有測試失敗                                      |
| 未授權         | 沒有核准不撥號。有核准但錄音沒量過也不撥號                                                                                                             | 後者沒有測試 → `clip_not_measured`，撥號 0 次                                              |
| 檔案異動       | 正式錄音改一個位元組、少一包、不見，分別在載入前與核准後                                                                                               | 觸發流程沒有測過核准後的異動 → 載入前不撥號。核准後由 UA 拒絕該檔並退出                    |
| 測試確實會失敗 | 逐一改壞模組、清單與 UA 共 18 處                                                                                                                       | 17 處有測試失敗。剩 1 處是重複防線，兩道一起拿掉就會失敗                                   |

問句先說完、轉接請求後到，而且 assistant 沒有再開口時，兩個條件都成立，仍會播 H06 第二句。這是原有規則，測試也固定了這個結果。

證據在主工作區的 `.local/voice-e2e-86-run-001-dev-11/20261229/`，含指令、SHA 與通過數。`probes` 與 `formal_status` 全部維持 `not_run`。

### DEV-7：2026-12-27 原交付

本節保留當時的版本、日期與測試數。

DEV-7 是新增能力，base 為 `2dff602965e9`。沒有可對照的舊版觸發，因此「舊版」欄記錄原始量測或開發中的失敗。

| 驗收項             | 原始碼依據                                                  | 舊版重現 → 修正版結果                                                                                                                                                             | 證據                                        |
| ------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| ① 重現缺口         | `case-map.json` 的 `needs_scenario_audio_trigger`           | `check.py` 在 `ace7a47fea`、`7970a9adff` 都退出 0，16 案與變體各送出 0 個指令 → `triggerRows` 逐次核對同一清單，多一案或少一案就停止                                              | `repro/`                                    |
| ① 逐案缺料         | `prepare`、`createTriggerRun`                               | 沒有觸發 → 每個缺件列出案號、角色與原因，且不撥號                                                                                                                                 | `audio-triggers.test.mjs`                   |
| ② 掛斷只限本次操作 | `call-source.mjs` 的 `readPendingBooking`、`ENDINGS.hangup` | 18 組探針在 `3eabe0fa74` 有 10 組誤掛 → 沒有資料庫讀回時 0 次掛斷，有讀回時只有 3 組符合條件的掛斷，誤掛 0                                                                        | `repro/r09-results.json`、`r09-after-*.log` |
| ② 掛斷實測         | `HANGUP_BASES`、`auditOutcome`                              | 見[隔離實撥](#隔離實撥) → `committed_unannounced` 成立，`accepted_pending` 未通過                                                                                                 | `isolated/run-1` 至 `run-3`                 |
| ② 逾時實測         | `authorizeReplyLoss`、`ENDINGS.lost_reply`                  | 第一輪未放行 → 後兩輪同一收據、同一訂單、無重複                                                                                                                                   | `isolated/run-2`、`run-3`                   |
| ③ 錄音與角色       | `loadTriggers`、`TRIGGER_ROWS`                              | 68 號人聲的 A01 為 11／3、A04 為 6／11、A05 為 0／0 → 換聲音、字形或停頓後都是 11／11。四句仍缺，列出原因                                                                         | `audio/`                                    |
| ③ 核准語句         | `readPreparedGrant`、`preparedUtterance`                    | 沒有核准檔 → `authorization_required`，不讀取也不猜測語句                                                                                                                         | `audio-triggers.test.mjs`                   |
| ④ 反例             | 三個模組                                                    | 缺權、錯案、別通、過期、亂序、重播、取消、錯內容、錯雜湊、截斷、以錯誤代替語音、漏查結果都有測試 → 完整 scenario 回歸 538／538。刻意改壞 29 處，測試抓到 28 處，剩 1 處是重複防線 | `regression-scenario.log`、`mutants/`       |

證據目錄為主工作區的 `.local/voice-e2e-86-run-001-dev-7/20261227/`，`SHA256SUMS` 記錄雜湊。

### 退修項目

審查對象為 `a931447a9b0b`。修正由 Supervisor 準備的 `trigger-return.patch`（SHA-256 `0329bd6c…`）為底，另補相鄰情境。證據在同層的 `20261227-return-1/`。

| 項目                    | 修改位置                                                | `a931447a9b0b` 重現 → 修正後                                                                                                                                                                                                                                        | 證據                              |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| F1 授權錄音播不出來     | `audio-triggers.mjs` 的 `loadTriggers`、`grantedClip`   | 三案都是 `missing: []`，但真正的 `createUaCaller` 在 `play()` 丟出 `The clip is not in the validated corpus`；缺 `clips` 陣列時丟出 `TypeError`；兩個角色共用一份錄音未被發現 → 6 句都送出相符的檔案；回報 `clip_missing`；拒絕載入。未核准或檔案不符的錄音不在清單 | `probe/before.json`、`after.json` |
| F2 審計中斷             | `trigger-execution.mjs` 的 `auditOutcome`               | 以正式 `createCorrelationHasher` 讀到空的操作或提案編號時丟出 `invalid_opaque_id` → `operation_settled` 記為 `violated`，其餘讀回照常執行                                                                                                                           | 同上                              |
| F3 斷線前的重連         | `trigger-execution.mjs` 的 `external`                   | 尚未斷線就收到第 1 代的重連與快照，沒有拒收 → 兩筆都是 `stale_generation`                                                                                                                                                                                           | 同上                              |
| F3 相鄰情境（自行查出） | 同上，`CONNECTION`                                      | 第二次斷線後重播舊斷線與舊快照、只有快照沒有重連、重連後又斷線，三種都仍播出 `resumeAfterReconnect` → 都不播。真正完成第二次重連時照常播放                                                                                                                          | 同上                              |
| 新測試確實會失敗        | `audio-triggers.test.mjs`、`trigger-execution.test.mjs` | 在舊模組上，相關測試 8 項失敗 → 全過。逐一拿掉 14 處修正，13 處有測試失敗，剩 1 處是重複防線                                                                                                                                                                        | `mutants/`                        |
| 完整 scenario 回歸      | `tests/e2e/voice-audio/scenario/*.test.mjs`             | 538／538 → 546／546，無略過。分三組同時執行，在 `efc809a582` 上，之後只改本檔                                                                                                                                                                                       | `regression/`                     |

### 第二次退修

審查對象為 `b11b1e5cc4a1`，修改都在 `trigger-execution.mjs` 的 `external`、`consider`、`followed`。Supervisor 準備的 `r06-order.patch`（SHA-256 `7f97f30a…`）能修好 F4 的五種情境，但單獨套用時，拒收的晚到斷線會讓舊的復原繼續有效，因此改寫並補上相鄰情境。證據在同層的 `20261227-return-2/`。

| 項目                                                  | `b11b1e5cc4a1` 重現 → 修正後                                                                                      | 證據                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| F4 斷線早於上一句、重連早於斷線、快照早於重連、負時間 | 四種都誤播 `resumeAfterReconnect`，沒有拒收 → 都不播，記為 `non_monotonic_clock`                                  | `probe/before.log`、`after.log` |
| F4 較早的更高代次斷線                                 | 覆寫代次，正常復原被拒為 `stale_generation` → 只拒收該筆，正常復原照常播放                                        | 同上                            |
| 相鄰：斷線前或中斷期間開始的問句、回讀                | 重連後仍放行下一句，包括 `confirmSecondRevalidated` → 不播，須重新聽到                                            | 同上                            |
| 相鄰：復原後的新斷線晚到                              | 只套用 `r06-order.patch` 時，拒收後照樣播放 → 該次執行停止                                                        | `probe/reference-patch.log`     |
| 相鄰：S05 授權到期早於確認句或受理                    | 誤播 `newCommand` → 不播                                                                                          | `probe/before.log`、`after.log` |
| 全部送達順序                                          | 27,404 組順序與時間，以另寫的規則逐一核對：誤播 1,998、漏播 32 → 兩者都是 0。只套用 `r06-order.patch` 為 94 與 32 | `orders/`                       |
| 新測試確實會失敗                                      | 新增 20 項，舊模組失敗 17 項。逐一改壞 17 處，16 處有測試失敗，剩 1 處是重複防線（負值也會被「早於上一句」擋下）  | `mutants/summary.txt`           |
| 完整 scenario 回歸                                    | 546／546 → 566／566，無略過，在 `d370f3cc06` 上，之後只改本檔                                                     | `regression/`                   |

### 限制

- 沒有使用真 provider、付費服務、部署或真人語音，不能當作 D2 或 D3 結果。
- R09 的 `accepted_pending`、錄音封存，以及所有 `probes` 都沒有正式觀測。
- 以按鍵（DTMF）確認而受理的命令沒有 `proposal_id`，須以 intent、確認證明與工作項目讀回。它不是語音觸發，本模組不涵蓋。
- 隔離環境沒有背景執行器，通知與稽核工作停在 `pending`，只證明已保存，沒有證明送達。
- 以 2026-12-29 的清單，四句仍無法讓辨識器聽懂（B01 第 1 句、R03、R06 兩句預約），所以 R09、H09、S05、R03、R06 與逾時變體還不能用真 provider 測語意。

## 執行方式

```bash
TMPDIR=/tmp timeout 300s node --unhandled-rejections=strict --test \
  tests/e2e/voice-audio/scenario/audio-triggers.test.mjs \
  tests/e2e/voice-audio/scenario/trigger-execution.test.mjs \
  tests/e2e/voice-audio/scenario/call-source.test.mjs
```

測試用的資料庫讀回、觀測來源與通話程序是替身。`trigger-audio/stand-ins.mjs` 的提示音與核准檔只供測試，不會進入正式清單。`trigger-execution.test.mjs` 的「The published recordings」一節改用正式錄音，需要 `python3`。
