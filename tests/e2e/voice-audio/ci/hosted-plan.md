# Hosted 語音驗證提案與離線預檢

`VOICE-E2E-CI-001-DEV-2` 從 2026-12-15 fetch 後的 `origin/dev` `610d5af78d638c78b8a8c5f5c56624a199d32911` 開始。依 [架構 §8–9](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) 及[驗收矩陣 §2–4](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md) 分開報告。原卡 `VOICE-E2E-CI-001` 保留正式 SCENARIO、全量 no-skip 及外部驗收。只有 COMPOSE 可接共用入口與實際 workflow。

## 基線與可用 ref

- `eb593b7c5d3272c31c563809f3cb30466c13679c` (#4002) 是基線祖先，至基線的 `ci/` 無差異。沿用 [discovery](README.md) 的獨立收集與逐案比對。[COMPOSE](../compose/smoke-plan.mjs) 的 `buildSmokePlan(loadCaseMap())` 只投影十步，維持 `not_run`，第 3 步沿用第 2 步收據，R04 仍只支援 D1。不能把已定價的 R03 預檢推算成 smoke 或 77 案 D2 通過。
- 以 `gh repo view --json defaultBranchRef`、`gh workflow list --all` 及兩個 ref 的 `git ls-tree` 核對。預設分支 `main` 位於 `35cf3d43d0b3e3965809ad8219b7f0f5639702e5`，已登錄 [ci.yml](../../../../.github/workflows/ci.yml)。此版 main 沒有 dev 的 `voice-audio-d1` job。dev 上該 job 僅在 PR 且 `scope.outputs.voice_audio_api_db` 為 true 時執行，檢查 PR head tree 是否有 api-db。
- dev 的 [舊 probe](../../../../.github/workflows/voice-d2-live-provider-probe.yml) 只有手動觸發，[SIP 模擬](../../../../.github/workflows/voice-sip-llm-sim.yml) 有路徑限定 PR 與手動觸發。兩者在上述 main 與 workflow 清單均缺席，不能假定指定 dev 就可 dispatch，亦不可借用其授權或結果。本提案在兩個 ref 均無已啟用入口。
- COMPOSE 接入前重查預設分支、Actions 登錄及啟用狀態，確認預設分支與指定受保護 ref 都含已審 workflow、相符事件及 inputs。另查完整候選 SHA 可取回、與獨立鎖定的來源相符，乾淨 checkout 後核對 `git rev-parse HEAD`。任何缺件、漂移或取不到來源都停止，不退回分支尖端、PR merge ref 或舊 probe。

## 修改前探針

在上述基線以 Node v22.23.2、`timeout 15s node --input-type=module` 直接呼叫 [preflightProvider](../provider/preflight.mjs) 及 [verifyArtifactBytes](../evidence/store.mjs)，退出 0。使用合成 VA-R03 請求，只模擬控制端資料與記憶體 bytes。無批准得到 `invalid_authorization`，只換 run SHA 得到 `authorization_scope_mismatch`，73,690 微美元估算上限少 1 得到 `budget_exhausted`，竄改 PBX manifest 得到 `artifact_digest_mismatch`。單換 checkout 或將費率有效期限設為 now 時，原 provider 的兩個輸入均未改變，仍回傳 `ok: true, liveAuthorized: false`。這兩者須由 CI 另核對，費用與核准判定仍歸 provider。機器摘要在本工作樹 `.local/VOICE-E2E-CI-001-DEV-2/baseline.log`。
