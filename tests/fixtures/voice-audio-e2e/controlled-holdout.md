# 受控真人語料資格檢查

`validateControlledHoldout` 只判定這一批語料的來源、逐段同意、格式、分區隔離與人聲下限。依 [A4](../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md#4-具體里程碑與退出條件)、[語料契約](README.md#真人同意與-final-holdout) 與 [C14](../../../docs/03-runbooks/project-supervisor-continuation-20261220.md#c14)，[#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885) 和 [#4072](https://github.com/ajoe734/drts-fleet-platform/pull/4072) 的 86 案、77 個 D2 義務與 130 段真人 holdout 分母不變。即使資格通過，D2 live、D3 通話、聲學代表性、獨立母語盲評和實際席位仍須另行驗收。

## 可信 hosted 呼叫端

只在已授權的隔離環境組裝依賴。由同一份受保護設定取得核准的 bucket 及綁定該桶的唯讀 client。授權登記必須每次查驗憑據版本、全部 claims、來源與當下撤回狀態。由呼叫端保證登記完整、跨批次 ID 穩定、近似腳本歸入同一家族，並確保 client 和登記本身不記錄敏感內容。

```js
import { validateControlledHoldout } from "./controlled-holdout.mjs";

// trusted 由 hosted 程式組裝。只將去識別的 manifest 當作資料傳入。
export async function checkBatch(manifest, trusted) {
  const { approvedBucket, objectClient, consentRegistry } = trusted ?? {};
  return validateControlledHoldout(manifest, {
    bucket: approvedBucket,
    getObjectVersion: objectClient?.getObjectVersion?.bind(objectClient),
    isConsentCurrent: consentRegistry?.isConsentCurrent?.bind(consentRegistry),
  });
}
```

- 一次傳入一份完整的 [v1 manifest](manifest.schema.json) JSON 物件，包含 `dev_tuning` 語音及 `final_holdout`。不能拆批、在呼叫前篩掉失敗樣本，或只交 holdout。入口無法察覺管理者漏交的紀錄。合成語音與噪音只允許倉庫已登錄的本機種子配對，既有 `validateCorpus` 會再核對配方和位元組，兩者均不計入人聲。不能由清單或命令列設定本機根目錄、bucket、endpoint、模組或授權策略。原 [離線 CLI](validate.mjs) 不會載入這個入口。
- [`getObjectVersion(key, versionId)`](../../../apps/voice-media-worker/src/recording/gcs-object-store-client.ts) 僅讀 `voice-audio-e2e/<sha256>.<json|wav|ulaw>`。取自受控 URI 的 generation 全程為十進位字串，回傳的 `versionId` 須完全相等，`body` 須為非空 `Uint8Array`，不回退到最新版。請勿向入口傳入寫入能力。
- 同批先查 schema、來源、已知合成雜湊及跨區的說話者、腳本家族、場次、原檔與轉碼重疊。每段真人錄音依序讀 JSON、核對 SHA-256 和全部 [claims](README.md#真人同意與-final-holdout)、呼叫 `isConsentCurrent(evidenceRef, claims)`。兩個參數均凍結，前者含憑據的完整版本位置與 SHA-256。只有嚴格的布林值 `true` 才讀該段 WAV 和 PCMU，重算雜湊、格式及轉碼。下一段重新查驗，通過結果不可當作日後播放授權。
- 每次讀取或登記查詢預設等候 10 秒。可信呼叫端可傳整數 `timeoutMs`（1 到 60000）。逾時後拒絕整批，遲來的答覆不能恢復流程。這不會取消底層請求，client 與登記須設自己的傳輸時限。

## 結果與拒絕條件

成功只回傳 `ok: true`、`min_samples`、`human_samples` 與 `strata`。每層只有語層代碼、樣本與不同說話者的下限及實際數。沿用 [原分層計畫](../voice-customer-service/stratified-corpus-plan.json)，只計入已驗證的 `human_consented` final holdout。

| 語層             | 最少樣本 | 最少不同說話者 |
| ---------------- | -------: | -------------: |
| 純國語           |       30 |              6 |
| 純台語           |       30 |              6 |
| 同句國台語混用   |       30 |              6 |
| 跨輪國台語切換   |       20 |              5 |
| 含英語品牌或地名 |       20 |              5 |

失敗只回傳 `{ ok: false, code }`。即使最後一段才撤回，也沒有部分統計。入口不輸出識別資訊、URI、憑據、音訊、標籤、播放描述或原始例外。

| 固定代碼                       | 條件                                                   |
| ------------------------------ | ------------------------------------------------------ |
| `dependencies_required`        | 缺核准桶、指定版本讀取或即時登記，或依賴設定不合法     |
| `tuning_required`              | 缺少同批調校語音                                       |
| `invalid_corpus`               | 清單、權利、來源、隔離、憑據、雜湊、音訊或格式驗證失敗 |
| `asset_unavailable`            | 物件讀取錯誤、逾時、版本缺失或不符、body 型別錯誤      |
| `consent_registry_unavailable` | 登記錯誤或逾時                                         |
| `human_consent_not_current`    | 撤回、查無授權或答覆未嚴格等於 `true`                  |
| `human_holdout_minima_unmet`   | 任一層的樣本或說話者人數不足                           |

## 離線驗收

以倉庫的 `manifest.json` 實跑，缺登記時得到 `{ok:false, code:"dependencies_required"}`。以禁止外連的測試替身補齊依賴後，仍得到 `{ok:false, code:"human_holdout_minima_unmet"}`，兩次受控讀取與登記呼叫均為零。真人維持 **0／130**。測試的正例只用程序產生的訊號和記憶體物件，不能據此增加真人或案例實測數。

從倉庫根目錄執行下列檢查。最後一條預期退出 1，回報 `human_holdout_minima_unmet`。

```sh
timeout 60s node --test tests/fixtures/voice-audio-e2e/controlled-holdout.test.mjs
timeout 180s node --test tests/fixtures/voice-audio-e2e/corpus.test.mjs
timeout 60s node --test tests/e2e/voice-audio/ci/discovery*.test.mjs
timeout 30s node tests/fixtures/voice-audio-e2e/validate.mjs --require-human-holdout
```
