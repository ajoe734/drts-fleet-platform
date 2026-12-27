# VA-B01 私有快照的傳輸檢查

僅驗單一 VA-B01 的既有證據能否完整交給報表。此層僅供未授權預檢，不接收正式通過結果。成功回傳只代表此時快照逐位元組相符。不得用來核准通話、上傳或計入任何 D2、D3。

呼叫端須提供靜止、專用、同一執行者所有的 0700 絕對路徑。來源 publication 是 publishBundle 的輸出。私有輸出 parent 由呼叫端另外配置，目錄生命週期由呼叫端管理。目錄內不允許並行寫入。每次 stageBookingArchive(parent, source) 都建立新的暫存目錄，寫入 0600 直接子檔並最後寫索引。只有報表通過前後兩次檔案比對才回傳位置。失敗即刪除此次建立的目錄，若清理失敗需隔離父目錄。

source 的 control 與 identity 採用 verifyUploadSummary 的控制端及執行身分，upload 是既有的受控摘要。profile、attemptedAt 由控制端固定。artifacts 為 URI 到 Uint8Array 的 Map，只接收已收集的位元組。binding 必須來自獨立收集器及審查來源，含 callIdHash、workerSessionIdHash 與各自採用 manifestSha256 的 receiptSha256、dispatchSha256、reviewSha256，分別對應唯一收據、唯一派遣及完整審查紀錄。不得從待檢資料自行填寫。程式僅比對外部給定的值，無法證明來源可信。

使用前再次呼叫 verifyBookingArchive(directory, source)，source 必須是原始受控快照。目錄、索引及原始內容一律私有，禁止上傳。正式入口仍須由單一負責人獨立核對同通 DEV-35 收音、狀態及來源、審查真實性、清理和授權。缺件即停止。此層不建立正式發布或去重登帳。

執行 timeout 20s node --test tests/e2e/voice-audio/compose/booking-archive.test.mjs 驗證輸入失敗時不落檔。
