# VOICE-W7-REBOOK-PREFLIGHT-20261212 換車預查與兩次確認

依據 VA-B11 與 VCS-CHANGE-001。原 #3817 同產品案例和收據測試保留。本輪從 `0c84d3253a17231f8d0509260d324b53bef24c4c` 重現，實作與測試版為 `6de248ce2dc8b07c64dff0620af9923c57ce7b8f`。交審提交另加本文件。完整候選 SHA 以任務 handoff 和 PR head 為準。下列問題由 owner 在本輪離線檢查發現，尚無獨立審查結論。

## 乘客能確認的範圍

- 在同一通話內，`get_booking` 讀取已授權原單，換車時將其 `replacement_task_ref` 當作 `prepare_booking_change` 的 `task_ref`。沿用後者回傳的 `task_ref` 呼叫 `prepare_booking`，帶入指定產品與需求。原單版本、乘客條件、通話與資格範圍必須相符。更正需求後必須重新預查。
- 通過預查才可 `prepare_booking_cancellation`。第一次權威覆誦說明取消期限、已知費用或費用不確定性、原單不會自動恢復、新方案須另行確認且建單及派車均無保證。第一次同意只取消原單。取得原單成功收據後，第二次須覆誦新單並取得新的肯定回答。取消後若重訂資格失效，回報原單已取消和重訂失敗，保留兩筆操作供查詢。
- 正向案例為企業派遣原單換成可售的三人即時計程車。六人輪椅車缺少正式能力證明，必須保留原單並交人工處理。一般原單修改與單獨取消另有正向案例。換車請求已成立的同一通話、同一原單，不能藉省略參照或重送先前的單獨取消繞過預查。

## 驗收紀錄

程式檔名相對於 `apps/api/src/modules/voice-booking/`。下表的 U、R、T 對應下方命令。日誌名稱相對於任務工作樹的 `.local/voice-w7-rebook-preflight-20261212/`。實作版為上列 `6de248ce2`，候選重跑結果另見 handoff 的 `final-*.log`。

| 觸發情境或驗收項                               | 原始碼依據與修改位置                                                                                                                                                                                            | 舊版重現與修正結果                                                                                                                                                         | 命令、版本、退出碼與證據                                                                                                                                                         | 限制                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 六人輪椅需求仍產生原單修改，且能預備獨立取消   | `voice-domain-tool-ports.ts` 的 `VoiceDomainToolPorts.executeToolCall`、`handlePrepareBookingChange`、`prepareReplacement`、`prepareRebookCancellation`                                                         | `0c84d3253` 產生 `change_booking`、無換車參照、可繼續取消。實作版要求預查，拒絕省略參照、降低人數或改報不可售車種                                                          | 舊程式加 `preflight.test.ts` 執行 U，退出 1，`before.log`。最初參照斷言用 `rebook_ref`，定稿沿用 `task_ref`。實作版 U 退出 0                                                     | 沒有保留車輛或推定有大型車可派                       |
| 工具參數影響既有 19 項契約                     | `packages/contracts/src/voice-agent-tools.ts` 的 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`                                                                                                                           | `88844c127` 起的參數擴充使 VOICE-LLM-01 失敗。`74c4b02ff` 沿用既有欄位，工具目錄保持相容                                                                                   | `voice-llm-redesign` 回歸退出 1，`regression1.log`。修正後子集 21 項退出 0，`regression2.log`。實作版 R 退出 0                                                                   | 初跑另有兩個檔案缺 S3 相依，與契約失敗分開處理       |
| 更正方案預查失敗，舊覆誦仍可取消               | `voice-rebook-preflight.ts` 的 `beginPreflight`、`latestRequest`、`verifiedBinding`                                                                                                                             | `74c4b02ff` 舊方案仍生效。`be75caebe` 先在通話鎖下記錄新嘗試，使失敗的更正也能取代舊預查                                                                                   | U 指定 `workflow.test.ts -t 'supersedes a previously'` 退出 1，篩掉 28 項，`before-correction.log`。修正後 U 30 項退出 0，`unit2.log`                                            | 未實測 PG 併發鎖                                     |
| 乘客開口導致播放代次遞增，或普通摘要缺原單編號 | `voice-rebook-confirmation.ts` 的 `canConfirmRebookStep`、`voice-confirmation.service.ts`，對照 `NativeVoiceRoute.handleBargeIn`                                                                                | `3b85548bc` 誤擋新回答，且普通摘要嘗試查換車事件。實作版拒絕較舊代次與重用回答，無原單的普通摘要不查換車事件，實際取消仍須有原單                                           | U 指定 `workflow.test.ts -t 'qualifies another product'` 退出 1，篩掉 34 項，`before-generation.log`。R 失敗 1 項，退出 1，`regression.log`。修正後子集 56 項退出 0，`rerun.log` | 語音來源及播放完成以測試資料提供                     |
| `voice_w7_rebook_preflight_20261212_evidence`  | `qualifyReplacement`、`qualificationHash`、`VoiceConfirmationService`、`VoiceBookingRepository.findConsumedProposalConfirmation`、`voice-booking-change-tools.ts` 與 `voice-booking-create-tools.ts` 的替代入口 | 實作版驗證不同產品、兩筆意圖與 `operation_ref`、兩次授權與確認、兩筆收據及冪等重送。拒絕錯單、舊版、過期、失去租約或授權、覆誦缺證、資格或費用變動。取消後重訂失敗不報成功 | 實作版 U 39 項、R 362 項均退出 0，無跳過。T 各項退出 0，見 `implementation-*.log`                                                                                                | D1 離線證據。未執行 PG、真實派車、電信、瀏覽器或部署 |
| `same_sha_independent_review_ci_dev_merge`     | 本任務候選分支與目標 `dev` 的 PR                                                                                                                                                                                | 待 Claude2 獨立審查、同版 CI 和合併紀錄                                                                                                                                    | 由 candidate lifecycle 綁定交審 SHA，合併 SHA 另記                                                                                                                               | 未驗。離線結果與單一 PG 測項均不足以驗收 VA-B11 全案 |

## 重跑方式與邊界

從 repo 根目錄執行。U 為本任務測試，R 為相關既有回歸，T 涵蓋測試引入的正式程式、變更檔案與差異檢查。

```bash
t=tests/unit/voice-w7-rebook-preflight-20261212
v=apps/api/src/modules/voice-booking
files=("$v"/{voice-booking.repository,voice-confirmation.service,voice-domain-tool-ports,voice-rebook-preflight,voice-rebook-confirmation}.ts packages/contracts/src/voice-agent-tools.ts "$t"/*.ts "$v"/voice-booking-{change,create}-tools.ts)
regression=(tests/unit/{voice-customer-service,voice-w7-rebook-receipt-20261212,voice-llm-redesign-20261207,voice-confirmation-readback-wiring-20261209,audit-voice-application-regression-20261018/{voice-domain-tool-ports,qualified-readback-composition}.test.ts})
# U
timeout 120s pnpm exec vitest run --maxWorkers=2 "$t"
# R
timeout 180s pnpm exec vitest run --maxWorkers=2 "${regression[@]}"
# T
timeout 150s pnpm exec tsc --project "$t/tsconfig.json" --incremental false --noEmit
timeout 120s pnpm exec eslint "${files[@]}" --max-warnings=0
timeout 60s pnpm exec prettier --check "${files[@]}" "$t/tsconfig.json" "$t/README.md"
git diff --check origin/dev...HEAD
```

- `fixture.ts` 使用正式工具解析、`VoiceBookingDraftService.qualifyResolved`、`ServiceProductService`、`ServiceAreaService`、確認狀態轉換及收據投影。儲存、已核實來電電話、訂單寫入與後續傳送使用替身。沿用 V0086、V0147 的意圖、提案、確認與事件結構，未修改 migration。正式 PG 行為限 GitHub 隔離環境驗證。
- 本機 R 在 `run` 後加 `--config .local/voice-w7-rebook-preflight-20261212/vitest.offline.ts`。該檔沿用根設定，僅將缺少連結的 `@aws-sdk/client-s3` 指到 pnpm 已安裝的 3.1094.0 實體套件。未改共用依賴或跳過檔案。
- 另以 `tsc` 探查所有 `voice-*.ts`，退出 2。初次缺 `nodemailer` 宣告且有兩處 TS2774，後者已修正。使用離線型別快取後，未變更的 `remote-smtp-mail.transport.ts` 第 109、110 行仍報 TS2375、TS2769，見 `type-interim.log`、`type2.log`。T 的型別結果僅涵蓋本任務匯入範圍。
