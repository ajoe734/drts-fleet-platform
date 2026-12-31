# 共用 SIP 入口的事件語音診斷

[run.mjs](../run.mjs) 走完原本十步 smoke 後，只有零費用的
`media_only_deterministic`、前三步成功、其餘七步全為
`live_not_authorized`，才可在同一組隔離資源上執行這批診斷。截斷回程、
拒絕預約與並行對照各自保留原流程。每通沿用原先的期限、取消與清場機制，
全批用十步原有的剩餘時間。診斷失敗會讓執行失敗，成功時仍是
`blocked`、退出碼 2、零個 live 通過。

## 哪些來電能撥出

[scenario-triggers.mjs](./scenario-triggers.mjs) 以正式 case-map 和
`triggerRows` 核對 `loadTriggers` 的清單。86 案中有 16 案需要事件觸發，
其餘 70 案維持原路。另列的 `d2_api_timeout_fault_variant` 引用 VA-R04，
保留 VA-R04 本身的 D1，分母不變。下表是目前隔離環境的素材與核准狀態。

| 案號                    | 來電角色與條件                                                                  |
| ----------------------- | ------------------------------------------------------------------------------- |
| A01、A02、A04、A05、R01 | 同通接妥後各播一句，僅驗媒體                                                    |
| H06                     | `requestHandoff` 後須同通收到轉接保留並聽完提示，才播 `withdrawHandoff`         |
| H07                     | 僅播 `requestHandoff`，驗分機響鈴與來電掛斷清場。原案故障探針仍未執行           |
| H11                     | 每種競態各打一通，依序播 `requestHandoff`、`requestCallback`、`confirmCallback` |
| H09、R09、S05、逾時變體 | `request` 共用的 B01 首句為 `clip_not_recognisable`                             |
| R03、R06                | `clip_missing` 分別缺 `main`、`requestFirst` 與 `requestSecond`                 |
| C07、G08、G11           | `first` 和 `followUp` 各須準備器核准，缺件為 `authorization_required`           |

每列先檢查素材與外部觀測，缺件會列出案號、角色與原因，連 UA 都不建立。
有核准時，環境須把 `grantCases` 和 `grantedClips` 交給同一個
`loadTriggers` 查驗。`triggerFeeds` 依契約訂閱提案到期安排、斷線、
重連、快照載入、授權到期與地點候選到期。來源須保留事件發生時間、代次
與本通雜湊。現有 VM 沒有這些額外來源，依賴它們的角色不能只靠時間放行。

## 時序與讀回

- 每通以 `library.playbackAssets` 建立 PJSUA2 來電端，撥號前再核對
  PCMU。UA、ARI、Worker 與 API 的觀測匯入同一個 `createCallSource`，
  由 `createTriggerRun` 發令。提示只選 `案號/角色` 鍵。正式提案回讀另由
  API 與同通播放完成事件綁定。模型替身僅供隔離診斷。
- H06、H07、H11 先在本通的模型端收到 PCMU，再由 Worker 執行轉接工具。
  隔離坐席領取同一筆佇列工作，核對資料庫、保留回應和 PJSUA2 響鈴。
  只有保留回應指定的分機、來電通道、坐席與 session 全數相符，才能辨認
  坐席的 ARI 事件。H06 另驗同一連線收到撤回語音、Worker 撤回、同次轉接
  取消及分機釋放。三案都讀回歸檔版本、雙向音軌及錄音告知。
- 每通掛斷後都等同通錄音封存完才撥下一通。Worker 封存時還會查詢原通話，
  太早撥號會讓這些遲到請求被當成跨通來源拒絕。沿用原本的 8 秒等候上限。
- API 對同一服務身分的每條路由，每分鐘只收 60 次請求，超過就拒絕 5 分鐘。
  Worker 的所有通話共用一個身分，連續撥號會合起來用完。代理記下每條路由
  最近一分鐘的次數，等到夠下一通使用才撥號。計算時扣掉通話途中會過期的
  舊請求，否則十通會多等約 100 秒，可能超過隔離驗收的 900 秒總時限。
  等待計入全批原有的剩餘時間，不延長單通或全批期限。仍收到 429 時，該通記為 `trigger_api_rate_limited`。
  這個等待只讓診斷留在限額內，不代表產品可承受同時多通。
- R09 指定 `committed_unannounced`。素材合格後，須在傳回 Worker 前查到
  同通、同提案的已提交收據及訂單，等來電端 BYE 才放回應。另讀回原來電
  leg 結束、媒體停止、重送同一訂單、唯一效果、後續工作和封存錄音。
  一般預約在回應前已提交，`accepted_pending` 仍未通過。逾時變體只在
  同筆交易讀回並獲准後遺失回應，再查詢結果。兩者缺首句，本批均未撥號。
  單元測試的替身僅驗條件，不能充當實撥證據。

## H11 回撥取代排隊

隔離來電使用合成的原號聯絡授權，只對當通有效。事前須有分機保留、
聯絡資料、回讀、競態協調、收據及雙向錄音的觀測能力，缺項記在
`gaps[].observation`。測試只檢查待處理任務，要求回撥嘗試筆數不變。
PBX 只連到隔離分機，沒有對外線路。

坐席會取得媒體的兩條路徑在撥前先以同版 Worker 的 `PbxGateway` 和
記憶體傳輸測試接手。若清空 AI 音訊後沒有靜音幀接續，PBX 可能在接手
時失去成對樣本。缺件 `handoffRecordingClock` 會阻止該通撥號，列入
`receipt.json` 的 `scenarioTriggers.missingObservations`，隔離驗收仍失敗。
這項檢查只能用來拒絕。實撥仍須由原通道提供掛斷時的歸檔及兩條音軌。

同一來電須等到 `handoff_requested` 並聽完問句，才能播放
[H10 原號回撥](../scenario/audio-triggers.md)。Worker 查詢原排隊、提出取代提案、
請求回讀。隔離語音端用可辨識的 PCMU 片段代表問句和逐字回讀，核對
Worker 所送原文、提案、播放代次、API 完播回應及來電端收到的整段音訊。
只有 C05 確認音訊命中才有相應逐字稿，Worker 自行判定同意。

[callback-race.mjs](./callback-race.mjs) 在代理收到 Worker 的確認請求時通知
分機接聽。兩個請求都到齊後才放行第一個，等 API 回覆再放行另一個。
分機接聽本身不能證明取得媒體控制權。

| 檔名後綴            | 交易及媒體讀回                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `callback_first`    | 同筆交易撤回原排隊、消耗確認、建立一筆任務及聯絡綁定。原接手遭拒，無坐席媒體 ACK 或坐席聲音。 |
| `agent_first`       | 接手改變 lease，原確認受阻，無成功收據。須看到同次轉接的媒體 ACK，來電端收到坐席測試音。      |
| `withdrawal_failed` | 在隔離資料庫只攔下該筆撤回更新。以序列核對一次失敗，查回滾後沒有回撥任務，再驗接手及清場。    |

每次都重查同通的任務、確認、排隊和結束狀態。三通各有獨立的通道、
提案及錄音，合計仍只佔 H11 一列。測試音只可驗傳輸與時序，不評語意。

原通話的錄音要錄到來電者離線為止，換人說話不能提早結束。每通須有
唯一一筆原通道的 `StasisEnd`，時間不得早於錄音終點，相差記在
`races[].stasisLagMs`。封存的兩條音軌另存為 `inbound.pcm` 和
`outbound.pcm`，讀回時重算雜湊與長度。人工接手的兩通，`outbound.pcm`
須錄到坐席測試音，回撥先贏那通不得有，長度記在 `races[].recordedSeatMs`。

## 自動驗收

沿用 [隔離驗收](./README.md#isolated-wiring)。`isolated-check.mjs` 讀回
原入口的 `logs/call-*/trigger-*.json` 和逐通封包，對照同一 SHA、
範圍、順序、角色、雜湊、實播、轉接及清場。每句須在主叫 RTP 內找到
唯一且連續的完整素材，並按發話順序出現。結果見 `receipt.json` 的
`scenarioTriggers`。所有案例與探針維持 `not_run`，沒有 D2 live 或 D3 證據。
原始錄音與封包僅留在私有驗收目錄。

```sh
timeout 300s node --test tests/e2e/voice-audio/compose/{callback-race,scenario-triggers,run-harness,drive-call,isolated-wiring}.test.mjs
```
