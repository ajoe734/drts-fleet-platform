# Gemini Live 用量驗證與保守計費

VOICE-COMPARE-GEMINI-USAGE-REPORT-20261230 處理 F20 語音比較的金額與資料正確性。

## 舊紀錄能確認的事

2026-12-29 21:51:43 UTC 的比較（`1c8ec53cdcfb79cd9a149f439d9d5eebfcc784e1`）在 Gemini 第 1 通收下兩筆用量後，因 `invalid_usage_report` 硬停。通話長 19.464 秒，工具另計入 0.06 美元的保守金額，後四通未撥。原始報告沒有被拒的欄位或檢查項目，**無法確認該次根因**。以下案例均為合成資料，無法據此認定當時省略了特定欄位或採用哪種加總方式。本次沒有付費重跑。

## Google 文件與工具的計費規則

[Live 訊息](https://googleapis.github.io/js-genai/release_docs/classes/types.LiveServerMessage.html#usagemetadata) 可帶有 [UsageMetadata](https://googleapis.github.io/js-genai/release_docs/interfaces/types.UsageMetadata.html)。Google SDK 將各個計數標為可省略。[Live 指南](https://ai.google.dev/gemini-api/docs/live-api/capabilities#token-count) 說明伺服器會定期回報。這些契約沒有承諾哪一種組合一定會在中途出現。下表區分欄位定義和比較工具用來守住預算的估算方式。

`P` 代表 promptTokenCount，`R` 代表 responseTokenCount，`T` 代表 totalTokenCount，`E` 代表已回報的 thoughtsTokenCount 加 toolUsePromptTokenCount。兩個支援模型都沿用工具的費率，未分類輸入按音訊輸入計，未分類輸出、思考與工具用量按最高的音訊輸出費率計。報告的 token 分類與費用包含這些保守估算，實際帳款以供應商帳單為準。

| 文件依據與輸入                                                                                                                                                                                                                                                              | 工具如何計入預算                                                                                                                                  | gemini-usage.test.ts 離線案例                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [LiveUsageMetadata](https://ai.google.dev/api/live#LiveUsageMetadata) 定義 T = P + R，思考與工具另列                                                                                                                                                                        | 若完整 Live 計數滿足此等式，加計 E。例 P=10、R=2、T=12、E=8 共計 20，無明細時為 150 微美元                                                        | Live total excludes、Live thoughts、Live tools                                                                               |
| [SDK UsageMetadata](https://googleapis.github.io/js-genai/release_docs/interfaces/types.UsageMetadata.html#totaltokencount) 與 [Vertex 回應](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/GenerateContentResponse#UsageMetadata) 的總數含 E | T 已涵蓋 P + R + E 時只計一次，既有的未分類差額全按音訊輸出計。Vertex 相容欄位 candidatesTokenCount 沿用含 E 的規則。兩個輸出計數同時存在必須相等 | SDK total includes、uncategorized remainder、既有 cost-meter-and-budget.test.ts 的 F3                                        |
| [SDK 可選計數](https://googleapis.github.io/js-genai/release_docs/interfaces/types.UsageMetadata.html) 中有正整數 T，省略 P、R 或兩者                                                                                                                                       | 缺 P 時全額按音訊輸出計，不扣快取或文字折扣。只有 R 缺少時按 T − P 估輸出。Live 部分回報無法分辨是否含 E，採較高的 T + E，可能多計                | total only、prompt omitted、response omitted、partial with extras、prompt and extras、missing prompt even with cached detail |
| [Live SDK](https://googleapis.github.io/js-genai/release_docs/interfaces/types.UsageMetadata.html) 或 [Vertex SDK](https://googleapis.github.io/js-genai/release_docs/classes/types.GenerateContentResponseUsageMetadata.html) 省略 T，輸入和輸出計數均明列                 | 用 P + R + E 重建正整數總額。明列 0 與省略不同。若仍缺任一側則硬停                                                                                | total omitted、Vertex total omitted、explicit zero response                                                                  |
| [ModalityTokenCount](https://googleapis.github.io/js-genai/release_docs/interfaces/types.ModalityTokenCount.html) 的 modality、tokenCount 可省略，[分類列舉](https://googleapis.github.io/js-genai/release_docs/enums/types.MediaModality.html) 限定合法值                  | 有合計可核對時，僅明列文字類別與數量才減按文字費率。其餘按音訊計，明細未列出的部分仍包含在合計內。無法辨認的空項目、錯誤型別及超額明細均拒絕      | detail count omitted、omitted modality、partial text detail、rejects                                                         |
| [定期回報](https://ai.google.dev/gemini-api/docs/live-api/capabilities#token-count) 與 [生成及回合結束訊號](https://ai.google.dev/api/live#BidiGenerateContentServerContent)                                                                                                | 逐筆計入，不相減或延後。較早回報不能抵後續模型輸出或工具呼叫，後續未回報即結束回合或斷線仍硬停。單獨的 generationComplete 不增加用量              | charges periodic usage、enforces the shared budget                                                                           |

## 如何判讀拒絕紀錄

`provider-usage-preload.mjs` 的 `extractGeminiUsageObservation` 只轉送已知的計數與明細結構。一般訊息沒有 usageMetadata 可照常處理，若欄位存在但形狀錯誤，仍送交 `gemini-usage.mjs` 的 `inspectGeminiUsage` 驗證。`pricing-and-budget.mjs` 的 `parseGeminiUsagePayload` 保留原本回傳用量或 null 的介面。

- `CostMeter.recordUsageEvent` 拒絕後立即計入原有 0.06 美元上界，停止並掛斷。若整通都無合格用量，結算仍補足原預留額。上限、預留規則與零重試設定維持原值。
- `ledger-store.mjs` 的 `recordIncrementalSpend` 在同一把檔案鎖內寫入金額、停止狀態和 `gemini:invalid_usage_report` 事件。讀取該筆 `entries[].usage_rejection`，可與報告的 `providers.gemini_live.cost_ledger.calls[].usage_rejections[]` 對照。
- `failed_check`、`field`、明細的零起算 `index` 表示工具第一項失敗的檢查。例 `insufficient_counts` 表示既無總數也湊不齊輸入與輸出，`inconsistent_extra_counts` 表示總額無法對上計數規則。`provider_cause` 留為 `unknown`，因工具無法從欄位判斷上游原因。
- `fields` 只記固定欄位名、是否出現、型別和計數欄位的有限數值。明細保留順序。字串內容、原始物件、自訂鍵名、音訊、逐字稿和憑證都不寫入診斷。

## 離線驗證

在儲存庫根目錄執行。單檔案例使用合成訊息、程序間訊息的 JSON 序列化和隔離帳本。整組測試另編譯 worker，使用本機回環連線與模擬服務。

```bash
timeout 90s node_modules/.bin/vitest run --no-cache tests/unit/voice-provider-comparison/gemini-usage.test.ts
timeout 480s node_modules/.bin/vitest run --no-cache --maxWorkers=2 tests/unit/voice-provider-comparison/
```

舊版重現、修正後 SHA、退出碼及各項驗收證據見工單所指的 `.local/voice-compare-gemini-usage-report-20261230/RESULTS.md`。`same_sha_independent_review_ci_dev_merge` 由獨立審查與 GitHub bus 記錄。
