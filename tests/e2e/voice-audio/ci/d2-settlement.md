# D2 當次執行的費用核對

`VOICE-E2E-CI-001-DEV-30` 處理 F20 的費用正確性與授權。原卡 `VOICE-E2E-CI-001` 保留 `hosted_approval_budget_privacy`。本卡只做離線讀回，不開啟付費路徑、不寫帳本、不登錄 hosted 驗收。

## 查核起點

開發 VM 的基線為 `origin/dev` `7f4598c1eb677f72175f2704894574b3c2584059`。與 2026-12-30 盤點版 `15cbfa9f8de0a519fb43342abc077418be7ed1d4` 相比，ci、provider 與 evidence 目錄沒有變更。

- [preflightApprovedD2](d2-approval.mjs) 以核准上限 `holdUsdMicros` 保留本次費用。[preflightD2Ledger](d2-ledger.mjs) 的 `inventory` 排除當次，下一次才會查到這筆結算。
- [verifyUploadSummary](upload-summary.mjs) 核對五個版本、GitHub run 和 attempt 及所有受控物件。基線在失敗案例有兩條連線、無逐筆費用原件時仍可驗過摘要。摘要沒有 job ID 與實際費用。重現使用合成資料，Node v22.23.2 退出 0，見主工作區 `.local/VOICE-E2E-CI-001-DEV-30/baseline.mjs` 與 `baseline.log`。
- [validateBundle](../evidence/validate.mjs) 只加總已回報的用量。付款端須另外確認每條連線、各項費用及漏報，才能減記。

## COMPOSE 接回位置

由 `VOICE-E2E-COMPOSE-001` 在唯一入口的 teardown 結束、已停止收費、確認清理、保全並讀回私有證據後核對。原 job 已結束才能採用結論，強制中斷時由受保護控制端接手。保留第一個失敗或取消。缺證維持完整預留並擋下後續執行。超額保留異常金額並拒絕結算。核對成功也沒有執行權或 live 通過數。
