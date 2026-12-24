# VOICE-READBACK-LENGTH-20261224 · 覆誦不重複唸地址補充，且能在上限內播完

## 問題

付費模擬第 23 次（GitHub run `51474844704`，序號 27，候選 `5abf52234`）有一通在覆誦時
一格聲音都沒送出，之後靜音。media worker 拒絕超過 30 秒的確認語音
（`MAX_CONFIRMATION_TTS_AUDIO_MS`）。

- **已證實**：API 把司機看的「（乘客描述：…）」原樣接在地址後唸出，地址已有的道路名
  會再唸一次。本卡測試在舊版 `6d8cacca4` 重現了重複唸的文字。
- **推論**：該次失敗就是音訊過長。收據沒有地點描述，也沒有合成結果，無法直接證明。同參數
  的離線重現，兩站都帶道路名時是 33.2 秒。
- **付費模擬唸覆誦的是 espeak 替身（語速 155），不是 Google**，所以那次失敗不能用來推估
  正式語音的速度。

## 行為

### 1. 唸給來電者的，和給司機看的分開

選定地點時另存 `pickupPlan.readback`（`voice-location.service.ts` 的 `spokenNotes`）。
`address.address`、`addressName`、`passengerDescription` 不變，司機仍看到完整描述。

| 來電者的描述                             | 覆誦                                 |
| ---------------------------------------- | ------------------------------------ |
| 地址已有的道路、門牌、行政區或地標       | 不唸。中文數字、全形、臺／台視為相同 |
| 開頭重複，後面有新資訊                   | 只唸新資訊                           |
| 「不要停某路」「某路口」「3號出口」      | 整句唸，不拆開，縮短時也一樣         |
| 與地址不同的道路、段、門牌、之號、行政區 | 所在的整個子句一定唸，縮短時也保留   |
| 上述資訊旁邊的「不要…」「不是…」         | 一起保留，不會只剩地點               |
| 路口的兩條路，至少一條不在地址裡         | **兩條一起唸**                       |
| 行動需求與 `required_capabilities` 相同  | 只唸一次                             |

路口兩條一起唸是刻意的：只唸地址沒有的那條，會聽成另一條路。既有整合測試
`voice-r03-geo-ordinary-taxi-pickup-align-20261211` 也這樣要求。

### 2. 上限 26 秒，固定規則縮短

`fitReadback`（`voice-confirmation.service.ts`）依序嘗試，第一個放得下的就採用：

1. 完整措辭（建單的措辭與舊版相同）
2. 精簡的固定句與口語時間
3. 從最長的補充描述開始（超過 15 字，再來超過 8 字，最後全部），只留必唸的子句

**補充描述只有「整句唸」和「不唸」兩種，不會從句子中間切斷**，因為切剩的字可能意思相反。
有省略時會加一句「其他描述會交給司機。」。上下車地址、時間、人數、需求，以及與地址矛盾的
子句，不會省略或截斷。

必要內容本身就放不下時：

- `prepare_*` 回 `needs_input`、`data.reason = "readback_too_long"`，**不寫入任何提案**。提示依
  工具而定：預約與改單請來電者縮短地點描述，回撥縮短時段；其餘措辭固定，來電者無從縮短，
  只建議轉人工。
- `present_confirmation` 再擋一次（例如部署前已存的提案），**不建立確認**。

### 3. 改單、取消、客服案件、回撥

- **改單**：以前只說「更新上車地點」，現在唸新的上下車地址、時間與訂單短碼，套用同一套
  規則。模型看到的 `diff_summary` 仍不含地址。
- **取消**：改唸訂單短碼（與簡訊相同的末 8 碼），任何訂單編號都放得下，最長約 14.3 秒。
  提案與回傳的 `booking_ref` 仍是完整編號。
- **客服案件**：過長的說明在覆誦中截短，存下的內容完整。
- **回撥**：縮短固定句。時段放得下時維持原格式，放不下才改口語時間。

## 26 秒怎麼來的

沒有做付費量測，正式 Google 語音的實際語速**仍未量過**。

- Google 只說明 `speakingRate` 1.0 是該語音的原生速度，沒有每秒音節數；我們沒有設定這個值。
  （[AudioConfig](https://docs.cloud.google.com/text-to-speech/docs/reference/rest/v1/AudioConfig)）
- 採每音節 230 毫秒，相當於 170 位朗讀者中最慢的約每秒 4.3 音節。該研究涵蓋 17 種語言，
  沒有可讀到的國語專屬數字。
  （[Coupé et al. 2019](https://pmc.ncbi.nlm.nih.gov/articles/PMC6984970/)）
- 停頓另外加上，數字以最長的唸法計。
- 26 秒距離 30 秒，允許實際語音再慢 15%。

與既有 espeak 紀錄比對，比例穩定，表示估算能反映文字長短：

| 同一趟行程           | 本卡估算 | espeak 155 實測 | 比例 |
| -------------------- | -------- | --------------- | ---- |
| 無補充               | 16.2 秒  | 24.4 秒         | 1.50 |
| 上車帶道路名         | 19.3 秒  | 28.8 秒         | 1.49 |
| 兩站都帶道路名       | 22.4 秒  | 33.2 秒         | 1.48 |
| 兩站都帶道路名與門牌 | 25.6 秒  | 38.1 秒         | 1.49 |

> **付費模擬請注意**：espeak 155 比估算慢約 1.5 倍，26 秒的覆誦會唸到約 39 秒而被拒。
> 上限針對正式語音，不涵蓋 155 的替身。替身改為 240 時約為估算的 0.93–0.95 倍，放得下。

來源在 canonical root 的
`.local/voice-e2e-live-provider-001-dev-4/5abf52234/run-51474844704/readback-length/`
（`lengths.log`、`rates.log`、`limit.log`）。

## 第一輪退修（候選 `06ac0fcd1`）

審查紀錄在 canonical root 的
`.local/voice-readback-length-20261224-review-claude2-06ac0fcd1/README.md`。

| 必修                                                     | 原因與修改位置                                                                                                | `06ac0fcd1` → 本候選                                                                                                        | 證據                                                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1. 縮短時切掉句子，否定、出口、路口不見（建單與改單）    | `must` 只取路名前 8 字並止於路名。改取整個子句（`spokenNotes`）                                               | 「家門口那邊的中正路」→「不要停在全家門口那邊的中正路」；「…5號」→「…5號出口的手扶梯旁邊等」；「…中正路」→「…中正路口等車」 | offline「a shortened note is never cut inside a clause」，建單、改單各 12 項；PG「keeps a negation whole…」 |
| 1. 同類情形（自行追查）                                  | 沒有路名的描述會切在第 15 或第 8 字（`fitReadback`）；否定在另一個子句或另一項線索時會被丟掉（`spokenNotes`） | 「大樓旁邊的便利商…」（原話是不要停）→ 整句不唸並說明；「中正路」→「不要停那裡，中正路」                                    | 同上                                                                                                        |
| 2. 約 0.73% 的訂單無法用語音取消，提示還要求縮短地點描述 | 覆誦唸完整訂單編號。改唸短碼（`spokenOrder`）；提示依工具而定（`READBACK_REMEDY`）                            | `voice-30476a24-…2839` 與全數字的最長編號：`readback_too_long` → 可取消                                                     | offline「a long order or case number never blocks a request」11 項；PG 以短碼取消訂單成功                   |

其他固定措辭的覆誦也核對過：補充案件會唸完整案件編號，最長的 `C-日期-FS-<uuid>` 全為數字時
估算 25.6 秒，仍放得下（已加測試）；退款最長 17.5 秒，回撥不唸編號。

82 項離線測試放到 `06ac0fcd1` 的原始碼執行：32 失敗、50 通過；本候選全過。其中 9 項是取消測試：
4 項真的被拒，另外 5 項在舊候選放得下，只因測試要求唸短碼而失敗，**不算退步的重現**。

## 驗收對照

| 驗收項                             | 修改位置                                              | 舊版 `6d8cacca4` → 本候選                         | 證據                                                         | 未驗項                     |
| ---------------------------------- | ----------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------ | -------------------------- |
| (1) 不重複唸，司機內容完整         | `spokenNotes`、`sayStop`                              | 重複唸 → 只唸地址與新資訊                         | offline「does not repeat the address」；PG 第 1 項           | 無                         |
| (1) 矛盾必須唸出                   | `SpokenNote.must`                                     | 未縮短時舊版也會唸；縮短時舊版無此行為 → 一律保留 | offline「what contradicts the address…」；PG 第 2 項         | 無法辨識的地標矛盾，見下節 |
| (2) 上限與固定縮短                 | `estimateReadbackMs`、`fitReadback`                   | 無上限 → 24 種組合中 22 種放得下，2 種回報過長    | offline「holds for 24 combinations」                         | 正式語音實測               |
| (2) 過長不建立確認                 | `savePreparedProposal`、`presentProposalConfirmation` | 照樣建立 → 不寫入                                 | offline「asks for a shorter…」；PG 第 4、5 項                | 跨產品換車，見下節         |
| (3) 語速以文件與紀錄推估           | `SYLLABLE_MS`、`MAX_READBACK_MS`                      | 不適用                                            | 上一節                                                       | 正式語音實測（需付費）     |
| 同路不同門牌、上下車同路、多項需求 | 同上                                                  | 同上                                              | offline `CONTRADICTIONS`、「one stop's address…」、24 種組合 | 無                         |
| 改單與預約                         | `handlePrepareBookingChange`、`handlePrepareBooking`  | 改單不唸地址 → 唸新地址                           | offline「changing a booking」；PG 第 1、3 項                 | 無                         |
| 覆誦、確認、訂單一致               | 以上全部                                              | PG 5 項全失敗 → 全過                              | `readback.postgres.test.ts`                                  | 無                         |

舊版執行同一批 52 項：39 失敗、13 通過。其中 9 項只因舊版沒有 `estimateReadbackMs`
而失敗，**不算行為重現**；其餘 30 項是舊版行為不符。

PG 測試使用正式 migration、正式 repository 與工具流程，只替換地理供應商、電話媒體與派車
邊界。

## 執行結果

受測版本 `26e3991c339a1e2ef2708044848d99b9f4a5cf20`（之後只新增本 README），環境為開發
VM，PostgreSQL 為本輪自建的暫存容器（postgis 16-3.4，已移除）。

| 檢查                                                           | 結果                         |
| -------------------------------------------------------------- | ---------------------------- |
| 本目錄：離線 47 項、真 PostgreSQL 5 項                         | 52 通過                      |
| `tests/unit/voice-*`、`uv-exec*`、`audit-voice*`（不接資料庫） | 7,388 通過、2 逾時、170 略過 |
| 上述 2 項逾時單獨重跑                                          | 通過                         |
| 語音單元中需要 PostgreSQL 的檔案                               | 160 通過、15 略過            |
| `tests/integration/voice-customer-service/**`（真 PostgreSQL） | 373 通過、3 失敗、4 略過     |
| `apps/api` 與本目錄的 `tsc`；修改檔案的 eslint、prettier       | 通過                         |
| root 全量 typecheck、同 SHA hosted CI                          | 本機未跑，由 CI 執行         |

- **3 項失敗與 4 項略過**：退款 VA-B09、VA-B10（2 項）與 `w7-r03-rebook` 都限定在 GitHub
  環境執行，本機無法驗證。失敗訊息為
  `Refund PostgreSQL probes require GitHub-hosted execution`。
- **2 項逾時**：機器同時有其他工作，超過單項 5 秒上限。`callback-null-deadline.test.tsx`
  是網頁畫面測試，不載入本卡修改的檔案；同機舊版 `6d8cacca4` 兩次都逾時，本候選另跑兩次
  都通過。`main-confirmation-readback-wiring` 單獨重跑 9 項全過。

重跑方式：

```bash
pnpm exec vitest run tests/unit/voice-readback-length-20261224/readback.offline.test.ts
UV_BOOKING_TEST_DATABASE_URL=postgresql://… \
  pnpm exec vitest run tests/unit/voice-readback-length-20261224/readback.postgres.test.ts
```

## 請審查者留意

- **無法辨識的地標矛盾可能不唸**。道路、門牌、行政區的矛盾靠文字規則辨識。兩個不同的
  店名無法判斷，縮到最後一級時會省略，並說「其他描述會交給司機。」。
- **建單完整措辭仍唸原始時間格式**。範圍外的 VA-B02 重播
  （`voice-w7-sip-replay-prep/replay.ts`）要求該格式；回撥時段同樣受
  `voice-customer-service/callback-null-deadline-verifier-bridge.test.ts` 限制。要全面
  改成口語時間，需要另外授權修改這兩處。
- **契約與 media worker 都沒有變動**。`needs_input` 是既有結果，worker 不會因此結束通話。

## 範圍外發現

- **跨產品換車的覆誦現在就可能播不完**：取消覆誦估算約 70 秒，重訂約 38 秒。既有 W7 測試
  要求其中包含原始時間與新方案全文，縮短需要產品決定，所以本卡只去掉重複描述，沒有對它
  套用上限。
- `voice-location-select-missed-20261223/README.md` 仍寫改單覆誦不含完整地址，已經過時。
- 覆誦因其他原因失敗時整通靜音，是另一個缺陷，本卡沒有處理。
