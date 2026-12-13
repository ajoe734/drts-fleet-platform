# 目標語音客服：國台語混用與對話式地點確認

- 日期：2026-12-07，Asia/Taipei。
- 狀態：目標設計，待實作與驗收；本文不代表任何供應商已通過台語或真實電話測試。
- 目標架構：[持續語音對話與單一工具執行架構](target-voice-customer-service-architecture.md)。
- 工具、確認與交接權威：[對話與工具契約](target-voice-dialogue-and-tool-contracts.md)。
- 驗收權威：[目標語音客服驗收](../04-uat/target-voice-customer-service-acceptance.md)。
- 現況引用固定於 `05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a`；現況與目標分開描述。

## 1. 產品決策

乘客可以直接用國語、台語、兩者混雜，夾帶英語店名或地方慣稱說明需求。整通電話由同一原生語音 LLM 維持脈絡、理解更正並選擇工具；不先問「國語按 1、台語按 2」，也不為每個語種、地址類型或業務意圖切出一個對話流程。

「我佇 XX 路佮 YY 路彼間便當店邊仔，明仔載九點欲去醫院」應當是正常的訂車輸入。系統需要分別釐清乘車時間、城市與路口、是哪間店，以及真正能上車的位置。乘客不必先知道門牌、經緯度、行政區全名或系統的地點分類。

聽懂台語、正確理解國台語混用、能用自然台語回覆，是三種需要分開驗證的能力。不能因供應商有某語音或某語言代碼，就把三者都標成可用。未驗證台語口說時，可在已能正確理解的前提下自然詢問「我用國語跟您確認，可以嗎？」；這不應自動變成轉人工的理由。若乘客確實無法理解可用回覆語言，或關鍵需求仍無法釐清，模型才依實際對話選擇協助方案或 `request_handoff`。

地點處理採「原始說法 → 累積線索 → 查可信地圖資料 → 自然消歧 → 確認上車點 → 業務服務檢查」。LLM 負責理解與提問，Geo 模組提供地點依據，訂單／派遣模組決定該產品是否能在指定時間與位置服務。

### 1.1 可驗收要求

| 編號 | 要求 |
|---|---|
| LANG-01 | 一句與跨輪對話都可混用國語、台語及英語專名，不需要語種選單。 |
| LANG-02 | 語種變化不清空工作、訂單參照、地點線索或對話歷史，也不重新開始一個任務。 |
| LANG-03 | 原始音訊來源、可用的轉錄異文、語意整理與標準化地名分開保存並可追溯。 |
| LANG-04 | 台語理解、混語理解、台語回覆、重要摘要回讀分別具有版本化能力證據。 |
| LANG-05 | 對名字、時間、數量、否定、更正及確認語句測試語意正確性，不能只看逐字轉錄。 |
| LANG-06 | 回覆語言尊重乘客明確偏好；不因一句英文店名把整通電話切成英文。 |
| LANG-07 | 供應商變更仍使用同一 session orchestration、工具契約與收據；不得建立永久舊新雙入口。 |
| LANG-08 | 單次聽不清以有資訊量的追問恢復；不把固定重試次數或語種分數當自動轉人規則。 |
| LANG-09 | 重要回讀及自然確認支援已驗證語言，綁定同一份後端 proposal 與真實播放／回答來源。 |
| LANG-10 | 未通過的語言能力保持未啟用或明確限制，不能以文字測試／語言名稱替代真話機證據。 |
| GEO-01 | 接受路口、地標、相對位置、入口及逐步補充資訊，門牌不是唯一合法輸入。 |
| GEO-02 | 同一地點工作可累積、更正及撤銷線索；上車與下車地點、去程與回程互不覆蓋。 |
| GEO-03 | 行政區、店家、道路、入口及座標的事實來自可信資料；模型猜測保持未核實。 |
| GEO-04 | 地標身分、地理點、實際會合點及可服務上車點分開表示。 |
| GEO-05 | 消歧問題優先使用乘客能觀察的差異，不強迫方位、完整門牌或數字選單。 |
| GEO-06 | 不把 ANI／來電號碼、服務品牌或電話進線當成乘客的 GPS 位置。 |
| GEO-07 | 地點候選與選擇使用後端參照及版本，不能由模型填入未核實經緯度。 |
| GEO-08 | 訂車、改單與提交時重驗地點有效性、產品服務範圍、接送點及資源條件。 |
| GEO-09 | 地點更正使相關未提交 proposal 失效；已受理訂單必須走正式改單工具。 |
| GEO-10 | 可選位置分享、替代會合點及人工協調都保留選擇；不要求所有乘客有智慧手機。 |
| GEO-11 | 司機／車端收到可執行地理目標、位置版本及乘客說法；自由文字備註不能代替目標。 |
| GEO-12 | 查不到或無法驗證可上車點時誠實保留未解決狀態，不以虛構店家或座標完成建單。 |

## 2. 同一對話中的語言處理

### 2.1 語言觀察與回覆偏好分離

session 保存以下不同概念，不能只剩一個 `currentLanguage`：

| 資料 | 內容與用途 | 權威來源 |
|---|---|---|
| `input_language_observations` | 以輸入片段記錄可能語種、混用情況與未聽清部分；可缺省，不是工具路由條件 | 原生語音處理結果及可用轉錄 |
| `reply_preference` | 乘客明確指定的回覆語言，或尚未明說時的暫定偏好 | 對話中的明確表達／可撤銷推定 |
| `verified_reply_capabilities` | 目前部署版本經實測可用的語言、口音與重要回讀能力 | 後端能力設定與驗收證據 |
| `place_alias_observations` | 同一地點的原始讀音、地方俗稱、候選正式名稱及其關聯 | 乘客線索、經治理的別名資料及地圖結果 |
| `unresolved_fragments` | 必須補問的時間、地點、人數或否定等片段 | 目前對話狀態；不能自行補成已確認值 |

語言觀察可標註 `cmn-TW`、`nan-TW`、`en` 或混用，但這些只是資料標籤。實際工具權限由 session scope、資源、控制權與業務狀態決定，不依語言標籤選出另一條 intent handler。

原生音訊直接進入同一模型。轉錄可以協助稽核、搜尋及客服接手，但不是先做 ASR 分類後才能進入對話的必要入口。關閉輸入轉錄時，runtime 仍須能把原始 utterance、輸入順序及工具呼叫關聯起來；不能因此失去確認或工具結果回送能力。

### 2.2 原話、整理與來源證據

對每一個有業務意義的線索，保存下列層次：

1. **來源**：runtime 建立的 utterance reference、輸入起訖事件、必要且符合保存政策的音訊參照。
2. **原始表達**：可取得的轉錄、台語書寫或音近異文，保持原內容；轉錄不確定不等於乘客說錯。
3. **語意整理**：例如「明仔載早起九點」整理成相對日期加上午九點；仍需依通話的 Asia/Taipei 日期解析。
4. **標準化候選**：例如地方慣稱可能對應的正式道路／醫院名稱，必須有來源或查詢結果支持。
5. **目前採用值**：乘客語意選擇加上後端驗證的結果，記錄版本與曾被取代的線索。

模型整理出的 `description` 不要求逐字出現在 ASR 轉錄中。若「彼爿的便當店」被整理成「路口對面的便當店」，後端應驗證來源關聯、候選及查詢範圍，不能用 `transcript.includes(query)` 判斷這個整理是否允許。字面相同也不能證明語意正確；遇到影響行程的歧義，仍要問乘客。

不得讓模型自填可信音訊證據、`source_utterance_refs` 或身份驗證旗標。runtime 將本次輸入與工具呼叫補入 trusted envelope；跨輪線索由後端取自目前的地點工作。模型選到的標準地名是可核對的假說，不自動成為權威地址。

### 2.3 回覆與重要資訊

平常回覆跟隨乘客可理解且已驗證的語言，維持自然簡短，不每句都先國語再台語重複一次。涉及店名、入口、日期、金額、人數或取消後果時，以後端資料為事實來源，使用已驗證的讀法；不得把「台語聲線念國語文字」視為自然台語回覆。

若模型不確定某專名，可說「您說的是 XX 路、靠近 YY 醫院那一間嗎？」或詢問招牌特徵；不要求乘客改說系統的正式分類名稱。數字、否定及更正尤其要連同上下文理解，例如「毋是九點，是十點」「不是明天，是後天」「不用取消，改時間就好」。

當乘客指定台語，而目前只驗證了台語輸入與國語輸出，系統應說明當下可用方式並確認乘客能否接受。若可接受，保留原工作接續；若不接受，模型可轉接會該語言的現有客服隊列，並把所需語言帶入交接需求。隊列能力仍由後端真實席位配置判定，模型不能承諾必有台語專員。

重要確認沿用[工具契約](target-voice-dialogue-and-tool-contracts.md)：先 `present_confirmation`，回讀完成後由同一 LLM 理解乘客回答，再 `respond_to_confirmation`。不同語言的「好」「免」「先不要」「好，但是改明天」必須以語意區分；語言變化本身不抹掉已完成的業務收據。

### 2.4 供應商能力證據與故障處理

每個可部署組合以 `provider + model/version + audio configuration + prompt version + tool-contract version` 登錄能力證據。至少分開記錄下表，不使用「多語支援：是」一個欄位概括：

| 能力 | 必要證據 |
|---|---|
| 國語理解 | 真實電話音訊中的意圖理解、關鍵欄位、修正及否定結果 |
| 台語理解 | 不同母語者、口音、速度與情境的任務結果；含全台語與混語 |
| 台語回覆 | 母語評審檢查可懂度、自然性及語意正確性；不能只檢查聲音名稱 |
| 專名與地點 | 地方俗稱、台語讀音、英語店名及同音路名的消歧結果 |
| 自然確認 | 混語確認／拒絕／更正與背景人聲下的實際提交結果 |
| 工具持續對話 | 真實 function call、同一 session 回送、插話、等待與晚到收據 |
| 電話品質 | 實際 SIP/PBX 編解碼、重採樣、回音、噪音與丟包條件下的表現 |
| 延遲及成本 | 使用相同情境、工具等待及通話長度量測，標明設定、日期與費用來源 |

供應商文件只作選型與可測範圍的輸入；現場驗收才決定本產品能對外承諾的語言能力。本文未替任何供應商背書台語能力，也未宣稱現有語言清單已完成測試。

正常語言切換不重建 provider session。技術故障需要更換 provider 時，仍由同一 orchestrator 接手，先 fence 舊連線，再從可信工作狀態與收據恢復；舊音訊及未完成確認不能跨 generation 繼續使用，已受理交易依原 operation reference 對帳。替換 provider 必須符合相同工具與確認契約，不增加永久的傳統分類器備援入口。沒有可用 provider 時使用既有技術故障轉接／回撥機制，保留尚未完成的工作。

## 3. 對話式地點解析

### 3.1 四種不同的確定程度

| 層次 | 已知道什麼 | 仍不能直接推論什麼 |
|---|---|---|
| 語意線索 | 乘客提到兩條路、店家及「旁邊」 | 不能推論城市、店家存在或精確位置 |
| 地標身分 | 地圖或治理資料找到確定的店家／路口 | 店家 POI 中心不一定能停車，也不一定是入口 |
| 會合位置 | 已確定哪一側、入口或指定接送點 | 仍須確認該產品、時間與車種能否服務 |
| 可執行接送目標 | 後端核實地點與接送點規則、產品／路線條件 | 不代表現場臨時交通狀況永遠安全或車輛必已到達 |

LLM 不產生「看起來合理」的座標。地圖供應商的精確 POI 也不等於已驗證合法路邊上車點；接送點必須有營運資料、可用路網／接送區資料或適用的權威來源。未知的現場條件交由既有司機／車端營運流程處理，不能讓模型用話術宣稱已驗證。

接送資格依產品區分。**一般計程車**使用該產品既有接送政策、可信道路／位置資訊、服務區與會合描述判定是否可接單，司機仍負責到場後的實際停靠；不要求把全城路邊先建成自駕等級的 approved-zone 資料庫。若位置可定位且符合產品政策，單純缺少預先建檔的路邊點不應阻止普通叫車。**自動駕駛產品**則必須使用其核准接送點與運行範圍／條件（ODD）約束。`pickup_plan` 記錄本次採用的資格依據及仍需現場判斷的事項，不能把一般計程車的可接單判定宣稱為已驗證每個現場交通條件；真正不可服務或仍無法定位時才繼續協調。

對自動駕駛服務，`prepare_booking` 還必須核對核准服務範圍、可用接送點、路線／車輛運行限制及當時可售運能。語音代理只提交乘客服務需求；不直接修改車輛運行範圍或控制車輛。

### 3.2 線索圖與查詢計畫

一個 `location_task_ref` 對應一項業務工作的一個位置欄位。後端保存可追加與取代的線索，不只是反覆覆蓋一段 address 字串：

| 線索 | 例子 | 使用方式 |
|---|---|---|
| 行政／服務區 | 「台南市」「在安南區」 | 縮小範圍；由進線品牌推定的服務區只標為查詢提示 |
| 道路／路口 | 「XX 路和 YY 路交叉口」 | 交由有路網／交叉口能力的 Geo provider 查驗 |
| 地標 | 「便當店」「醫院急診」 | 查店家或設施，可能產生多個候選 |
| 相對關係 | 「旁邊」「對面」「後面巷子」 | 先關聯到已知地標，再釐清可觀察差異 |
| 入口／側別 | 「急診門口」「紅色招牌這一側」 | 對應有來源的入口或接送點；不靠地標中心替代 |
| 移動限制 | 「坐輪椅，不能過馬路」 | 用於挑選可行會合方案，不自行要求乘客跨越道路 |
| 原話／更正 | 「不是那間，是對面」 | 撤銷舊候選假設，保留歷史，重新解析相關 proposal |
| 自願分享位置 | 乘客選擇開啟位置分享 | 保存來源、時間與精度；不能當成無誤差的上車點 |

模型提出語意查詢計畫，後端限制品牌、可用資料源及搜尋成本，再組合既有 Geo search、道路／路口查詢、POI 及核准接送點資料。能用現有 Geo module 擴充的能力留在該模組；不為地址理解另建一個自主 agent 或一套平行地圖服務。

本地別名庫可收錄經審核的地方慣稱、舊店名、台語讀音及入口說法，附正式地點身分、適用地區、來源與有效期間。搜尋時可用別名提升召回，但必須再核對正式地點與現況。個人歷史上車點只有在授權範圍內才可作提示；不能把別人的住址或未授權歷史資料交給模型。

### 3.3 消歧原則

每次優先問能排除最多實際候選、而乘客容易回答的一個問題：

- 不知城市時：「是在台南市的 XX 路嗎？」；只有已知服務區涵蓋且無歧義時才免問。
- 同路口有兩家店時：「您在超商同一側，還是對面那一側？」；差異必須來自工具資料或乘客描述。
- 大型設施時：「是急診入口，還是正門接送區？」；不得編造不存在的入口。
- 「店旁邊」仍可能對應多條路邊時：「您站的這一側，招牌朝著 XX 路還是 YY 路？」；乘客不知道路名，就改問可見地標。
- 若乘客不能移動：「您先留在原處，我確認這側有沒有可用的上車點。」；不得為了完成流程要求高齡或行動不便者任意過街。

不要先把三個地址完整念完，再要求乘客「按 1／2／3」。模型可說候選差異並接受「靠超商那家」「不是前門，後面那邊」這類自然回答。只有一個搜尋結果也不能直接當作乘客已選定；模型應依描述核對關鍵差異，或自然問一句確認位置。

無匹配時，模型可以改問行政區、附近店名、路口或入口；若可用則提供自願位置分享、已核實替代接送點或人工協調。沒有固定「兩次不清楚就轉人」規則；同時也不允許無效重複追問。模型應根據是否取得新資訊、乘客可承受的互動與可用工具自主調整。

## 4. 單一 `resolve_location` 契約

此節擁有地點工具的目標參數與結果欄位；公開工具目錄仍只有一個 `resolve_location`。正式 schema 落在共用 registry，provider catalog、API validator 與測試由同一來源產生，不各寫一份不同版本。

### 4.1 模型參數

以下 TypeScript 是目標契約的可讀表示，不是已存在的實作。三種 mode 使用 discriminated union，schema 必須拒絕跨 mode 不適用欄位：

```ts
type LocationField = "pickup" | "dropoff";
type LocationClues = {
  locality?: string;
  road_names?: string[];
  landmark?: string;
  relation?: "near" | "beside" | "opposite" | "behind" | "at_entrance";
  entrance_description?: string;
  mobility_constraints?: string[];
};

type LocationClueUpdate =
  | {
      op: "set";
      field: "locality" | "landmark" | "entrance_description";
      value: string;
    }
  | {
      op: "set";
      field: "road_names" | "mobility_constraints";
      value: string[];
    }
  | {
      op: "set";
      field: "relation";
      value: NonNullable<LocationClues["relation"]>;
    }
  | { op: "remove"; clue_ref: string };

type ResolveLocationArgs =
  | {
      mode: "search";
      task_ref?: string;
      field: LocationField;
      description: string;
      clues?: LocationClues;
    }
  | {
      mode: "refine";
      field: LocationField;
      location_task_ref: string;
      expected_resolution_version: number;
      description: string;
      clue_updates: LocationClueUpdate[];
      reject_candidate_refs?: string[];
    }
  | {
      mode: "select";
      field: LocationField;
      location_task_ref: string;
      expected_resolution_version: number;
      candidate_ref: string;
      pickup_point_ref?: string;
    };
```

`description` 是模型對當前說法的語意整理，`clues` 是初次查詢的可查驗線索，均不是權威地理事實。陣列、字串長度及搜尋預算由共用 schema／API 設定上限。`refine` 的真正變更由同一 LLM 以 `clue_updates`／`reject_candidate_refs` 明確選擇，後端只檢查型別、參照、來源關聯與版本，再保存及查詢；後端不得再開另一個地址 LLM 或從 `description` 自行猜哪些舊線索應刪除。

`set` 表示設定該欄位目前完整值：有舊值時以新版本取代並保留歷史，陣列也是完整取代，不能把前門與後門偷偷累加成兩個同時生效的入口。`remove` 引用後端回傳、屬於相同 location task 的 `clue_ref`，明確撤銷該線索；`reject_candidate_refs` 排除乘客否定的現有候選，不改寫 provider 的地點事實。每次 refine 至少有一項有效 clue update 或候選排除；純問問題不需要偽造更新。

例如乘客說「不是前門，在後面巷口」，LLM 應將 `entrance_description` 設為後面巷口、排除前門候選；若無法確定新入口，先移除前門 clue 並追問。舊前門限制不能繼續生效。`expected_resolution_version` 必須符合目前修訂，更新、排除候選與使相關未提交 proposal 失效須在同一 CAS 邊界完成；舊版呼叫回傳版本衝突及最新摘要，不能自動合併後提交。

`search` 可用 `task_ref` 引用後端已回傳且本 session 可用的業務工作；後端建立或重用該 task 的指定位置欄位。**省略 `task_ref` 表示由後端建立新的草稿 task**，不表示沿用最後對話焦點、最後一張訂單或最近出現的地址。結果必須回傳 `task_ref`，模型後續查該工作的另一個地點、準備訂單與恢復時沿用此參照。同一 execution 的重送沿用原建立結果，不能又生出一個新 task；不需要另增一個 task 分類工具。

`refine`／`select` 依 `location_task_ref` 查回不可任意改寫的 task 與欄位歸屬，必須驗證 session／scope、`field`、版本及候選皆一致。上車候選不能拿到下車欄位，去程的 location task 不能套到回程。需要開始另一項工作時使用新的 `search`；需要補充目前位置時使用原 location task，不讓後端憑最後一次對話猜歸屬。

模型可傳的是不透明 `task_ref`，不是可信權限。runtime／API 驗證該參照後，把確定的業務 task、session、欄位版本、來源 utterance references、身份與 scope、owner lease／connection generation 綁到 trusted envelope。模型不得傳入經緯度、任意 `near` 點、tenant override、`verified=true` 或自製證據。

`select` 表示「這是目前理解的地點選擇」，不是對訂車交易的同意。模型只能引用目前工具已回傳、與相同 task／欄位綁定的候選。入口與接送點有多個可能時，後端要求補充；模型不能以候選排序第一名、空白入口或任意文字略過。

### 4.2 統一結果與參照

工具使用[統一結果 envelope](target-voice-dialogue-and-tool-contracts.md)。`data` 至少表達：

| 欄位 | 定義 |
|---|---|
| `task_ref` | 已驗證的業務工作參照；search 省略時由後端建立並回傳，後續工具必須沿用 |
| `location_task_ref` | 這個業務 task 的單一位置欄位工作，不等於整通電話唯一地址 |
| `field` | 固定為該 location task 的 pickup 或 dropoff，回傳後仍需在後續呼叫核對 |
| `resolution_version` | 後端修訂版；舊版本結果不得覆蓋新線索 |
| `current_clues` | 目前採用的 `clue_ref`、型別欄位與值；供同一 LLM 在後續明確取代／撤銷，不以描述文字暗中改值 |
| `resolution_state` | `collecting_clues / candidates / selection_required / resolved / operationally_validated` |
| `candidates` | 後端 `candidate_ref`、可讀名稱、地區、已核實差異、資料來源與有效期限 |
| `discriminating_questions` | 有事實依據的候選區別與建議問法；模型依語言與對話自然表述 |
| `location_ref` | 已由後端解析的不可變位置版本；未解析時缺省 |
| `location_kind` | `street_address / intersection / poi / entrance / pickup_zone / shared_pin` |
| `pickup_point_options` | 已知可供檢查的接送點參照、特徵及限制；不是任意生成的座標 |
| `operational_status` | `not_checked / needs_input / eligible / ineligible / unknown`，附適用產品／時間／版本 |
| `unresolved_constraints` | 尚缺城市、側別、入口、可服務點或來源等具體原因 |
| `expires_at` | 本次解析或資格證據到期；不代表永久地點身分一定消失 |

`resolved` 只表示後端核實地理目標；只有 `operationally_validated` 才表示已完成所列產品／時間的接送點檢查。即使後者成立，`prepare_booking` 與 commit 仍重驗可變條件。`location_ref` 本身不是任何品牌、車種、時間都可用的通行證。

`candidate_ref` 由後端限制在目前 session／scope／location task，保留 provider 身分與搜尋修訂的對應。候選重查後仍須比對穩定地點身分，不能假設 provider 暫存 ID 永不變；有身份衝突、失效或一對多時回 `needs_input`。工具回傳可讀資料足以支援對話，實際經緯度與來源鏈由後端保存並傳給訂單／派遣。

### 4.3 範例：兩個路口候選

下列所有地名與參照均為測試示例，不是實際地理資料：

```json
{
  "mode": "search",
  "field": "pickup",
  "description": "示例市 XX 路與 YY 路路口的便當店旁邊，乘客尚未說是哪一側",
  "clues": {
    "locality": "示例市",
    "road_names": ["XX 路", "YY 路"],
    "landmark": "便當店",
    "relation": "beside"
  }
}
```

```json
{
  "tool": "resolve_location",
  "outcome": "needs_input",
  "data": {
    "task_ref": "task_booking_example_1",
    "location_task_ref": "loc_pickup_example_1",
    "field": "pickup",
    "resolution_version": 2,
    "current_clues": [
      {
        "clue_ref": "clue_locality_example_1",
        "field": "locality",
        "value": "示例市"
      },
      {
        "clue_ref": "clue_roads_example_1",
        "field": "road_names",
        "value": ["XX 路", "YY 路"]
      },
      {
        "clue_ref": "clue_landmark_example_1",
        "field": "landmark",
        "value": "便當店"
      },
      {
        "clue_ref": "clue_relation_example_1",
        "field": "relation",
        "value": "beside"
      }
    ],
    "resolution_state": "selection_required",
    "candidates": [
      {
        "candidate_ref": "candidate_example_a",
        "label": "示例便當店甲",
        "region": "示例市 XX 路與 YY 路口",
        "verified_features": ["與示例超商同側"]
      },
      {
        "candidate_ref": "candidate_example_b",
        "label": "示例便當店乙",
        "region": "示例市 XX 路與 YY 路口",
        "verified_features": ["在示例超商對側"]
      }
    ],
    "discriminating_questions": ["您在超商同一側，還是在對面那一側？"],
    "operational_status": "not_checked",
    "unresolved_constraints": ["landmark_selection", "pickup_point_selection"],
    "expires_at": "2026-12-07T10:05:00Z"
  },
  "correlation_ref": "geo_execution_example_4"
}
```

此例 search 未帶 `task_ref`，結果回傳後端建立的 `task_booking_example_1`；接續查下車地點時 search 必須帶該參照，`prepare_booking` 也沿用它，不能重新省略而建立第二項工作。真實系統只能在資料確實提供「與超商同側／對側」時回傳上述特徵；不能為了好問問題而編造。來源及版本由候選後端紀錄保留，簡化示例未展示全部內部證據。

### 4.4 地點資料模型與訂單交接

在現有 dialogue snapshot、Geo 解析結果與訂單地點結構上擴充，至少區分：

- `location_task`：業務 task、pickup/dropoff、修訂版、來源線索、尚未釐清事項。
- `resolved_location`：穩定 provider identity、位置類型、核實座標、解析時間／有效期、地標／入口參照。
- `pickup_plan`：實際接送點、乘客所在側與步行限制、可服務產品、適用時間、路線／規則版本、尚待現場確認的限制。
- `passenger_instructions`：乘客原說法與已確認會合指示；以資料處理，不作模型系統指令。

資料結構名稱是設計概念，不要求新增四套服務或四張表；實作盤點後以既有模組與資料結構增補。核心是讓各層權威可分辨，而不是多建抽象。

`prepare_booking` 接收 `location_ref` 與必要接送點參照，重新驗證資料版本、資格、服務區、時間與運能，回傳可確認 proposal。不能只存一句「XX 便當店旁」作為備註就算成功定位。成功訂單交給司機或車端的內容必須同時具有機器可用的目標與人可理解的會合說明。

位置資料過期時可在後端重新解析，但不得在乘客已確認後悄悄改到另一入口或對街。若地點身分、接送點、費用、時間或其他重要條件變化，舊 proposal 失效，回到必要摘要確認；若只是重查同一不可變位置且條件未變，依明確版本政策處理，不做無意義重問。

### 4.5 錯誤與可恢復結果

| 原因 | 工具回應 | 同一 LLM 的下一步 |
|---|---|---|
| 缺城市／候選太多 | `needs_input`，回傳最有區辨力的缺項 | 問一個自然問題，再 `refine` |
| 地標找得到、側別不明 | `needs_input`，有來源的入口／側別差異 | 問可見地標，不直接採 POI 中心 |
| 候選過期／身分改變 | `needs_input` 或重查後新候選 | 說明差異，重新選定必要位置 |
| 已核實位置不在產品範圍 | `rejected`，附真實可用替代方案 | 說明限制、詢問是否改用替代點／產品 |
| 輪椅路徑或上車點無法驗證 | `needs_input` 或 `unavailable` | 不要求冒險移動；找其他已核實方案或協調 |
| Geo provider 暫時不可用 | `unavailable`，保留線索與 task | 可重試、等待或轉接；不可落到 fixture 座標 |
| 乘客只描述「我在這裡」 | `needs_input`，沒有假定位 | 問附近標誌；若可用才提出自願分享位置 |
| 模型給未見過的候選參照 | `rejected`，指出無效參照 | 重新查詢；不接受自造參照或座標 |

可選位置分享必須由乘客選擇，使用受控、短效且綁定本次通話的連結或既有 App 能力；回傳位置要保留時間、精度與來源。分享點可能在室內、樓上或路的另一側，仍要確認入口與會合點。分享不能成為沒有智慧手機乘客的唯一入口。

## 5. 完整對話與工具時序示例

以下台語文字只是對話語意示意，不是標準化台語語料或已驗證回覆腳本；正式驗收以真人錄音與母語評審為準。範例中的地圖差異、接送點及訂單結果均假設由測試工具資料提供。

### 5.1 國台語混用：路口便當店旁、預約與輪椅

| 步驟 | 對話／工具 | 狀態與必要結果 |
|---|---|---|
| 1 | 乘客：「明仔載九點欲去醫院。我佇 XX 路佮 YY 路口便當店邊仔，媽媽坐輪椅。」 | 同一 booking task 保存明日九點、輪椅、上車線索；醫院目的地仍待釐清。 |
| 2 | AI：「是在示例市的 XX 路嗎？我先確認您上車的位置。」 | 只問目前最重要的地區歧義，不要求語言選單。 |
| 3 | 乘客肯定；LLM `resolve_location(search, pickup, description, clues)`。 | 得到兩間便當店、有來源的超商側別差異；尚未取得可執行上車點。 |
| 4 | AI：「您在超商同一側，還是在對面？」乘客：「仝爿啦，免過馬路。」 | 保存同側及不過街限制；混語回答不丟掉輪椅需求。 |
| 5 | LLM `resolve_location(refine)`，再以候選參照 `select`。 | Geo 回傳該側核實接送點；若輪椅可達性未知，保持未完成並繼續處理。 |
| 6 | AI 釐清醫院與入口，對 dropoff 使用同一工具。 | 上、下車分別有 task reference，入口資料各自可追溯。 |
| 7 | LLM `prepare_booking`，引用兩個 location refs、預約時間及輪椅需求。 | 後端驗證實際產品、預約運能、接送點、適用費用與版本。 |
| 8 | LLM `present_confirmation`；乘客聽完後說「好，按呢就好」。 | 同一模型理解這次確認；runtime 綁定正確 proposal 與音訊來源。 |
| 9 | LLM `respond_to_confirmation(confirm)`，收到成功收據。 | 僅此時說預約已成立，依收據說明派車狀態；不宣稱車已到。 |

這條流程的難點是語意、地點與運能都要成立。僅把台語文字翻成國語，再套舊「預約→人工」規則，無法滿足需求。

### 5.2 地點更正：對面、後門及已準備的訂單

| 步驟 | 對話／工具 | 狀態與必要結果 |
|---|---|---|
| 1 | 已完成前門位置解析，`prepare_booking` 產生尚未提交的 proposal。 | 尚無訂單提交，不因 preview 就自動播放確認。 |
| 2 | 乘客：「毋是前門喔，我在後面巷仔，7-ELEVEN 對面。」 | 同一 LLM 理解否定及英語品牌名；後門線索取代前門假設。 |
| 3 | `resolve_location(refine)`，runtime 帶新的輸入與 location revision。 | 舊 pickup proposal 被標記失效；舊回讀／確認不能提交。 |
| 4 | Geo 找到兩個不同巷口；AI 問：「是靠停車場那個入口嗎？」 | 只能問工具已核實或乘客已提供的差異。 |
| 5 | 乘客補充後 `select`，`prepare_booking` 重新驗證。 | 新位置／費用／時間條件形成新 proposal；必要時說明變更。 |
| 6 | `present_confirmation` → 自然回答 → `respond_to_confirmation`。 | 只執行新版本；晚到的舊 Geo 或工具結果不能覆蓋。 |

若步驟 2 發生在舊訂單已受理之後，先以同一 operation receipt 查明結果，再使用 `prepare_booking_change`。不能把「等等，改位置」當成已自動撤回原訂單。

### 5.3 只有地標、沒有可驗證上車點

| 步驟 | 對話／工具 | 狀態與必要結果 |
|---|---|---|
| 1 | 乘客：「在老榕樹旁的便當店，店名我不知道。」 | 保存描述；不捏造店名、城市或座標。 |
| 2 | AI 問附近道路與行政區，`resolve_location(search/refine)`。 | 若只找到路口或 POI，回 `resolved` 與 `operational_status=unknown`。 |
| 3 | AI：「這附近我找到一個有標示的接送點。您看得到 XX 出入口嗎？」 | 只有資料已存在才能提出，且先確認乘客是否能安全、方便到達。 |
| 4 | 乘客：「我不能走遠，也沒有智慧手機。」 | 不要求開定位連結，不強迫移動，不把缺 GPS 當乘客錯誤。 |
| 5 | 若工具無法核實當前側別／接送點，模型 `request_handoff(assistant_judgment)`。 | 交接已知道路、原話、候選、行動限制及未決原因；不重問所有資料。 |
| 6 | 排隊期間乘客補充新地標，AI 保存並可繼續唯讀解析。 | 不在轉接排隊中另提交新訂單；若要恢復 AI 正常交易，先成功取消排隊。 |

這是因具體地理資料及乘客可用方式不足而協調，不是因「模糊地址」這個類別一律轉人工。

### 5.4 混語中的取消否定與服務切換

乘客在地點確認途中說：「毋是欲取消啦，是時間改一下。對了，昨天落一支 umbrella 在車上。」模型應保留目前位置工作，查明正在修改哪個行程，另記遺失物工作；不得因出現「取消」就取消訂單或轉人。地點對話暫停後再恢復時，仍使用原 `location_task_ref` 及最新版本；跨日行程與昨天遺失物不得共用同一組 pickup/dropoff。完整多工作與案件提交沿用[工具契約](target-voice-dialogue-and-tool-contracts.md)。

## 6. 測試資料與量測

### 6.1 語音資料分層

正式測試集以真人同意提供的音訊與治理過的合成情境建立，分開訓練／調整資料與保留測試集，避免同一說話者或相同錄音改字後流入兩側。台語書面腳本可協助整理情境，不能代替實際口說能力測試。

| 維度 | 必須涵蓋的樣本 |
|---|---|
| 語言 | 全國語、全台語、句中混語、輪次間切換、英語店名與品牌 |
| 說話者 | 不同年齡、口音、語速與音量；高齡者、自然停頓及自我修正 |
| 通道 | 真實手機／市話進線、產品 PBX、實際編解碼／重採樣設定 |
| 聲學 | 安靜、街道／車流、背景交談、回音、斷續音訊及插話 |
| 語意 | 否定、引用別人的話、假設問題、混語確認、更正時間／地址、多工作 |
| 地點 | 相同路名跨區、路口、同名店、倒閉／改名、醫院多入口、對街、巷口 |
| 營運 | 不可停靠側、輪椅不可達、範圍外、可用替代點、地圖失效、候選變更 |

每個樣本以完整對話任務為單位，標記關鍵資訊、可接受的消歧問題、工具／結果軌跡、禁止的交易與期待收據；不要只標一個 intent 類別。工具資料使用有版本的真實供應商證據或明確標記的測試 fixture，兩者結果不得混為線上可用證明。

### 6.2 必須報告的指標

| 指標 | 定義 |
|---|---|
| 關鍵資訊正確率 | 地點身分、側別、時間、人數、否定及修正等最終採用值正確的比例，按語言／口音／通道分層 |
| 任務完成率 | 可由產品自助完成且工具可用的情境中，取得正確業務收據的比例 |
| 混語恢復率 | 發生語言切換或自我更正後，保留既有工作並正確完成的比例 |
| 地點完成率 | 可解析樣本中形成正確位置與接送點的比例；地理 resolved 與營運 validated 分開計算 |
| 消歧輪數 | 到正確位置所需的有效追問輪數及分布；不能為減少輪數而猜測 |
| 無必要轉接率 | 有可用工具且乘客未要求真人的可完成樣本中，因語言／地址處理而提前轉接的比例 |
| 誤執行／錯位置交易 | 否定、更正、未確定位置或失效確認導致不應執行的交易數及逐案原因 |
| 回覆品質 | 母語評審的理解度、語意準確度及自然性，分別報告，不用單一平均掩蓋錯金額／錯地點 |
| 延遲 | 首個有用回覆、工具結果後回覆、消歧完成與插話停止的 p50/p95，附完整設定 |

表中的「工具可用」任務完成率及「可解析樣本」地點完成率是**診斷子指標**，不能作唯一產品完成率。發布報告以 [UAT 的完整 cohort 與分母規則](../04-uat/target-voice-customer-service-acceptance.md) 為權威，同時報完整測試群組成功率、工具不可用、位置未解析、營運不可服務、轉接及未測數量／比例，並保留相同樣本追蹤。工具失效、缺地圖資料或尚未接好的能力不得從完整分母移除；合規拒絕與成功建單也應分別報告。

發布必要案例不得出現未授權操作、錯位置建單、否定被當確認、虛構成功或重複交易；有限測試零次不代表真實世界零風險，仍需觀測與回收案例。任務完成率、延遲及自然性等數值門檻應在實測前由產品與營運寫入版本化驗收設定，並記錄各分層最小樣本數與評分方式；門檻未定、資料不足或未測試的語種保持未完成，不能只報總平均後宣稱通過。

必需負例包括「不是要取消」「好，不過改明天」、背景人聲的「好」、一個地標的對街、過期候選、同一俗稱跨行政區、沒有 GPS、乘客不能過街、語音 provider 斷線及候選查詢晚到。至少由具台語能力的評審檢視全台語及混語保留集；對關鍵語意有分歧的樣本需仲裁並保留判定理由。

### 6.3 驗收證據格式

每次測試記錄 case ID、輸入音訊與同意／保存參照、供應商和模型版本、PBX 音訊設定、prompt／schema 版本、工具資料版本、對話軌跡、位置／接送點版本、確認與交易收據、評審結果及失敗原因。案例 ID 對應 [UAT](../04-uat/target-voice-customer-service-acceptance.md) 的語言／地點案例。

所有現階段設計中的量測均為待執行；本文沒有把舊文字單元測試、模擬地圖或僅已編譯的 adapter 當成真實國台語客服完成證據。

## 7. 與現有基礎的銜接

此節只確認可依據的事實與設計約束，完整 A／B／C／D／E 逐檔處置由[選擇性重構盤點](../03-runbooks/voice-architecture-inventory-and-selective-refactoring.md) 統一管理。

| 已核對的現況 | 目標設計的處理 |
|---|---|
| `VoiceLanguageRouter` class 定義單一目前語言、1／2／3 DTMF 提示與 provider epoch，但本次在 `apps` 未發現建立該 class 的正式 caller；不能據此宣稱線上進線播放數字選語。coordinator 實際使用同檔的 `replyLanguagesFromEnv`／`resolveReplyLanguage` 回覆語言函式。[S1][S5] | 正式主線不接入數字語言 router；確認沒有 consumer 後，將未使用的 class／舊選語程式列 D 移除。保留並重構已驗證回覆能力及連線 fencing 基礎，支援自然混語與獨立回覆偏好。 |
| 地點工具結果與 snapshot 已可包含 `entranceId`，不是完全沒有入口欄位。[S2] | 擴充入口／側別／接送點來源與資格表達，重用可用欄位；不因重設計全部重寫。 |
| `selectedLocation` 已重新搜尋原始說法，將穩定 place identity 對到當次 candidate ID；已有對候選失效的處理。[S3] | 重用重新解析與身份比對原則，補 location task／revision／相對位置語意與更多解析類型。 |
| `VoiceLocationService` 驗證外部 provider、入口、provider identity、精確地址、座標來源與 120 秒有效期。[S4] | 保留可信來源及新鮮度要求；新增類型化的路口／POI／接送點驗證，不能只刪掉 exact gate 就允許任何點建單。 |
| 目前 native proposal 的位置處理要求 query 字面出現在當輪 transcript，並符合特定 intent／slot 條件。[S5] | 改由可信 utterance／工作版本與後端地點驗證關聯；允許混語標準化與跨輪累積，不再依單一 intent 放行。 |
| `GeoService` 已有搜尋的 near／locale、解析、反查、路線與來源處理；語音工具目前只取有限候選。[S6][S3] | 在既有 Geo 邊界補路口、關係及接送點能力；near 僅接收可信來源，locale 是搜尋提示而非對話分類器。 |

不保留兩套永久語言路由或新舊 `resolve_location` endpoint。未來部署依單一協調切換計畫更新 provider catalog、API schema、worker、地點資料與消費端；舊資料以明確遷移／歷史讀取保存，不能讓舊執行入口長期繼續接單。

## 8. 固定版本依據

- [S1：現有語言路由與已驗證回覆語言設定](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/language/language-router.ts)。
- [S2：現有語音工具與 snapshot 地點契約](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/packages/contracts/src/voice-dialogue.ts)。
- [S3：現有地點查詢、候選排序與 selectedLocation 重新解析](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)。
- [S4：現有 VoiceLocationService 的來源、入口與有效期檢查](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/geo/voice-location.service.ts)。
- [S5：現有 native proposal 的 transcript 字面比對](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts)。
- [S6：現有 GeoService 的搜尋、解析、路線與來源處理](https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/geo/geo.service.ts)。

[S1]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/language/language-router.ts
[S2]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/packages/contracts/src/voice-dialogue.ts
[S3]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
[S4]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/geo/voice-location.service.ts
[S5]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts
[S6]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/geo/geo.service.ts
