# W7 本機退款與重訂回歸

只在一次性、斷網的 PostGIS 16 環境執行。資料庫和測試程序共用同一個網路命名空間，只開放迴路介面。使用空白 tmpfs 資料目錄、合成資料與內建合成 PSP。測試程序需有 checkout、既有相依套件、Node、git、bash、python3 與 psql。

在這個隔離環境使用下列命令。請勿指向共享資料庫，或設定 CI、GitHub 身分、PGHOSTADDR、PGSERVICE。每輪建立新的管理庫，測試結束後比對前後清單並移除自己的容器。

```bash
set -euo pipefail
db=w7_test_$(tr -d - </proc/sys/kernel/random/uuid)
admin=postgresql://postgres@127.0.0.1:5432/postgres
psql "$admin" -X -v ON_ERROR_STOP=1 -c "CREATE DATABASE $db"
trap 'psql "$admin" -X -v ON_ERROR_STOP=1 -c "DROP DATABASE $db"' EXIT
W7_LOCAL_POSTGRES=1 UV_BOOKING_TEST_DATABASE_URL="${admin%/*}/$db" \
  timeout -k 10s 550s node node_modules/vitest/vitest.mjs run \
  tests/integration/voice-customer-service/w7-r03-{journey-geo,rebook}.integration.test.ts \
  --no-file-parallelism --maxConcurrency=1
```

本機僅接受上述固定主機、連接埠、角色和 `w7_test_` 加 32 位小寫十六進位字元的庫名。網址不得帶查詢參數。一般 `DATABASE_URL` 和 `PASSENGER_APP_TEST_DATABASE_URL` 無法啟用 W7。付款測試由 `openForW7()` 在同一伺服器另建模板，執行正式 `db-apply.sh` 並核對 migration checksum。每次重設都複製新庫，結束後清除案例庫與模板。重訂各自建庫並清理。

兩檔須零跳過，包含 VA-B09 一項、VA-B10 兩項及 VA-B11 四項。檢查 `.artifacts/voice-r03-postgres/` 的 journey 讀回與四份重訂紀錄。三份 assigned 案例的版本欄位在 `candidate_version`。本機紀錄使用 `source: local-postgres` 與實際 `sourceSha`，GitHub 識別欄位為 null。僅供本機元件回歸，不能替代 hosted R03 全量檢核、獨立讀回證據或原案 86 項旅程驗收。GitHub Actions 仍依原工作流程提供明示的測試網址、事件、PR head、checkout 與 run 識別。
