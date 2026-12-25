# F4 之後語音產品變更盤點與重新凍結選版清單（VCS-RELEASE-001-DEV-5）

- 日期：2026-12-24（UTC 11:2x 查核）。環境：本 VM 的 git 本地庫與 GitHub 唯讀查詢（`gh`），未觸發任何 CI、部署或供應商。
- 原卡：`VCS-RELEASE-001`（保留原交付與外部驗收，本卡不改）。接回：本卡合併後，把合併完整 SHA 回報 `VCS-RELEASE-001`。
- 本卡**不選定、不登錄 F5**，不宣告任何案例通過。選取規則的唯一出處仍是 [voice-customer-service-release-candidate.md](../voice-customer-service-release-candidate.md) §1；本文件只提供重新凍結前的盤點與條件。
- 重複工作檢查：看板（`ai-status.sh list`）與開放 PR（`gh pr list --search "F5 OR refreeze OR 重新凍結"`）均無人在做 F4 之後的重新凍結；僅 `VCS-RELEASE-001`（blocked）與已完成的 `VCS-RELEASE-001-DEV-4`（VA-A07/A08 切換回復核對器，與重新凍結無關）。
- 格式沿用 [voice-r03-f4-preflight.md](./voice-r03-f4-preflight.md)，F4 凍結背景見 [voice-r03-f4-freeze-20261221.md](./voice-r03-f4-freeze-20261221.md) §6。

## 1. 盤點基準

| 項目 | 值 |
| --- | --- |
| F4 | `adf35659c0094a012c3c08c027f0d2d5601ea2fe` |
| 盤點基準 B（盤點當下 `origin/dev`） | `b703860a4cb05aeededa9f5f74503afdea917b04` |
| `git merge-base --is-ancestor F4 B` | exit 0 |
| `git diff --shortstat F4 B -- apps packages infra` | 136 檔，+32,516／−1,442 |
| 其中檔名含 `voice` 的子集 | 36 檔 |
| 語音目錄（`apps/api/src/modules/voice-booking`、`apps/voice-media-worker`、`packages/contracts`、`infra/gcp/voice-pbx`、`apps/api/src/modules/callcenter`、`apps/api/src/modules/geo`）shortstat | 38 檔，+8,148／−737 |

語音子集以「路徑含 `voice`」界定（36 檔，§2.1 的 31 筆提交以此為範圍；`packages/contracts` 其他檔如 `e16eee0b5` #4318 不含 voice 字樣，不在表內）。不含 voice 字樣但被語音直接或間接呼叫的共用碼，改列於 §2.3 的共用碼提交表，並在 §4 逐卡判讀。

### 1.1 F4 → B 完整差異（`git diff --name-status F4 B -- apps packages infra`，136 檔）

```
M apps/agency-portal-web/app/login/page.tsx
M apps/agency-portal-web/components/trip-export-panel.tsx
M apps/agency-portal-web/lib/format.ts
M apps/agency-portal-web/lib/portal-auth-messages.ts
M apps/agency-portal-web/lib/translations.ts
M apps/agency-portal-web/tests/unit/agency-locale-switch.test.ts
M apps/agency-portal-web/tests/unit/auth-bff-routes.test.ts
M apps/api/src/modules/agency-access/agency-projections.ts
M apps/api/src/modules/auth/auth.controller.ts
M apps/api/src/modules/auth/iap-subject.adapter.ts
M apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts
M apps/api/src/modules/driver-profile/driver-profile.module.ts
A apps/api/src/modules/driver-profile/driver-push-registration.controller.ts
A apps/api/src/modules/driver-profile/driver-push-registration.service.ts
A apps/api/src/modules/driver-profile/driver-push-target.repository.ts
M apps/api/src/modules/driver-profile/driver-push.provider.ts
M apps/api/src/modules/driver-profile/driver-push.service.ts
M apps/api/src/modules/fleet-partner/supply-review.service.ts
A apps/api/src/modules/forwarder/forwarder-urgent-push.dispatcher.ts
M apps/api/src/modules/forwarder/forwarder.module.ts
M apps/api/src/modules/forwarder/forwarder.service.ts
M apps/api/src/modules/geo/voice-location.service.ts
M apps/api/src/modules/identity/access-review.service.ts
M apps/api/src/modules/identity/identity.repository.ts
A apps/api/src/modules/incident/driver-urgent-push.dispatcher.ts
M apps/api/src/modules/incident/incident.module.ts
M apps/api/src/modules/incident/incident.repository.ts
M apps/api/src/modules/incident/incident.service.ts
A apps/api/src/modules/owned-mobility/driver-proof-push.dispatcher.ts
A apps/api/src/modules/owned-mobility/driver-task-offer-push.dispatcher.ts
M apps/api/src/modules/owned-mobility/owned-mobility.module.ts
M apps/api/src/modules/owned-mobility/owned-mobility.repository.ts
M apps/api/src/modules/owned-mobility/owned-mobility.service.ts
M apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts
M apps/api/src/modules/passenger-app/otp/sms-common.ts
M apps/api/src/modules/platform-admin/platform-admin-workforce-records.ts
M apps/api/src/modules/platform-admin/platform-admin.controller.ts
M apps/api/src/modules/platform-admin/platform-admin.service.ts
A apps/api/src/modules/platform-presence/driver-reauth-push.dispatcher.ts
M apps/api/src/modules/platform-presence/platform-presence.module.ts
M apps/api/src/modules/platform-presence/platform-presence.repository.ts
M apps/api/src/modules/platform-presence/platform-presence.service.ts
M apps/api/src/modules/tenant-partner/tenant-partner.repository.ts
M apps/api/src/modules/tenant-partner/tenant-partner.service.ts
M apps/api/src/modules/voice-booking/voice-command-runner.service.ts
M apps/api/src/modules/voice-booking/voice-confirmation.service.ts
M apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
M apps/api/src/modules/voice-booking/voice-handoff.service.ts
M apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts
M apps/api/src/modules/voice-booking/voice-recording-context.ts
M apps/api/src/modules/voice-booking/voice-session.service.ts
M apps/api/tests/integration/access-review.integration.test.ts
A apps/api/tests/unit/access-review-multi-role-binding.test.ts
A apps/api/tests/unit/access-review-ops-realm-listing.test.ts
A apps/api/tests/unit/access-review-overdue-sweep.test.ts
M apps/api/tests/unit/driver-push-delivery.test.ts
A apps/api/tests/unit/driver-push-forwarded-order-dispatch.test.ts
A apps/api/tests/unit/driver-push-forwarder-dispatch.test.ts
A apps/api/tests/unit/driver-push-incident-dispatch.test.ts
A apps/api/tests/unit/driver-push-proof-dispatch.test.ts
A apps/api/tests/unit/driver-push-reauth-dispatch.test.ts
A apps/api/tests/unit/driver-push-registration.test.ts
A apps/api/tests/unit/driver-push-target-resolution.test.ts
A apps/api/tests/unit/driver-push-task-offer-dispatch.test.ts
M apps/api/tests/unit/owned-mobility.service.test.ts
M apps/api/tests/unit/tenant-partner.service.test.ts
A apps/api/tests/unit/tenant-user-role-stale-write.pg.test.ts
M apps/driver-app/app/_layout.tsx
M apps/driver-app/lib/api-client.ts
A apps/driver-app/lib/driver-push-bootstrap.ts
A apps/driver-app/tests/unit/driver-push-bootstrap.test.ts
M apps/enterprise-dispatch-web/app/account/security/page.tsx
M apps/enterprise-dispatch-web/app/account/security/totp/page.tsx
M apps/enterprise-dispatch-web/app/forgot-password/page.tsx
M apps/enterprise-dispatch-web/app/login/page.tsx
M apps/enterprise-dispatch-web/app/reset-password/page.tsx
M apps/enterprise-dispatch-web/components/ent-kit.tsx
M apps/enterprise-dispatch-web/components/enterprise-state-page.tsx
M apps/enterprise-dispatch-web/lib/portal-auth-messages.ts
M apps/enterprise-dispatch-web/lib/translations.ts
A apps/enterprise-dispatch-web/tests/unit/enterprise-account-page-landmarks.test.ts
M apps/fleet-partner-portal-web/app/login/page.tsx
M apps/fleet-partner-portal-web/lib/portal-auth-messages.ts
M apps/fleet-partner-portal-web/lib/translations.ts
A apps/passenger-app-web/app/account-deletion/page.tsx
M apps/passenger-app-web/app/account/page.tsx
M apps/passenger-app-web/app/auth/callback/[provider]/page.tsx
M apps/passenger-app-web/app/login/page.tsx
A apps/passenger-app-web/lib/auth/return-path.ts
M apps/passenger-app-web/lib/auth/translations.ts
M apps/passenger-app/app/+native-intent.ts
M apps/passenger-app/tests/unit/oauth-native-return-20261107/native-oauth-router-return.test.tsx
M apps/passenger-app/tests/unit/payment-bootstrap-flow-20261107/native-payment-cold-return.test.tsx
M apps/platform-admin-web/app/users/page.tsx
M apps/platform-admin-web/lib/translations.ts
M apps/referral-embed-web/app/globals.css
M apps/referral-embed-web/components/passenger-embed.tsx
M apps/referral-embed-web/components/referral-place-field.tsx
M apps/tenant-console-web/app/login/page.tsx
M apps/tenant-console-web/lib/portal-auth-messages.ts
M apps/tenant-console-web/lib/translations.ts
A apps/voice-media-worker/src/diagnostics/line-level/attach.ts
A apps/voice-media-worker/src/diagnostics/line-level/estimate-echo.ts
A apps/voice-media-worker/src/diagnostics/line-level/estimate-worker.ts
A apps/voice-media-worker/src/diagnostics/line-level/line-level-meter.ts
A apps/voice-media-worker/src/diagnostics/line-level/register.ts
M apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts
M apps/voice-media-worker/src/handoff/pbx-agent-leg.ts
M apps/voice-media-worker/src/media/confirmation-echo-reference.ts
M apps/voice-media-worker/src/pbx/external-media-protocol.ts
M apps/voice-media-worker/src/pbx/external-media-socket.ts
M apps/voice-media-worker/src/pbx/pbx-admission-client.ts
M apps/voice-media-worker/src/pbx/pbx-gateway.ts
M apps/voice-media-worker/src/pbx/stasis-call-controller.ts
M apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts
M apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts
A apps/voice-media-worker/src/providers/native-voice/openai-answer-transcript.ts
M apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts
M apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts
A apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts
A apps/voice-media-worker/src/providers/native-voice/spoken-event-prompts.ts
M apps/voice-media-worker/src/providers/native-voice/types.ts
M apps/voice-media-worker/src/server/native-confirmation-wiring.ts
M apps/voice-media-worker/src/server/native-provider-recovery.ts
M apps/voice-media-worker/src/server/native-voice-route.ts
M apps/voice-media-worker/src/server/voice-api-client.ts
A infra/gcp/dev/ops-drill/assess_scheduler_restart.py
M infra/gcp/voice-pbx/lib/constants.ts
A infra/migrations/V0152__driver_push_device_targets.sql
M packages/agency-auth/src/route-handlers.ts
M packages/contracts/src/index.ts
A packages/contracts/src/ops-job-roles.ts
M packages/contracts/src/voice-agent-tools.ts
M packages/ui-web/src/portal-auth.tsx
M packages/ui-web/src/portal-auth.types.ts
M packages/ui-web/tests/unit/portal-auth.test.tsx
```

### 1.2 語音子集（上列檔名含 `voice`，36 檔）

```
M apps/api/src/modules/callcenter/voice-handoff-queue.repository.ts
M apps/api/src/modules/geo/voice-location.service.ts
M apps/api/src/modules/voice-booking/voice-command-runner.service.ts
M apps/api/src/modules/voice-booking/voice-confirmation.service.ts
M apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
M apps/api/src/modules/voice-booking/voice-handoff.service.ts
M apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts
M apps/api/src/modules/voice-booking/voice-recording-context.ts
M apps/api/src/modules/voice-booking/voice-session.service.ts
A apps/voice-media-worker/src/diagnostics/line-level/attach.ts
A apps/voice-media-worker/src/diagnostics/line-level/estimate-echo.ts
A apps/voice-media-worker/src/diagnostics/line-level/estimate-worker.ts
A apps/voice-media-worker/src/diagnostics/line-level/line-level-meter.ts
A apps/voice-media-worker/src/diagnostics/line-level/register.ts
M apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts
M apps/voice-media-worker/src/handoff/pbx-agent-leg.ts
M apps/voice-media-worker/src/media/confirmation-echo-reference.ts
M apps/voice-media-worker/src/pbx/external-media-protocol.ts
M apps/voice-media-worker/src/pbx/external-media-socket.ts
M apps/voice-media-worker/src/pbx/pbx-admission-client.ts
M apps/voice-media-worker/src/pbx/pbx-gateway.ts
M apps/voice-media-worker/src/pbx/stasis-call-controller.ts
M apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts
M apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts
A apps/voice-media-worker/src/providers/native-voice/openai-answer-transcript.ts
M apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts
M apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts
A apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts
A apps/voice-media-worker/src/providers/native-voice/spoken-event-prompts.ts
M apps/voice-media-worker/src/providers/native-voice/types.ts
M apps/voice-media-worker/src/server/native-confirmation-wiring.ts
M apps/voice-media-worker/src/server/native-provider-recovery.ts
M apps/voice-media-worker/src/server/native-voice-route.ts
M apps/voice-media-worker/src/server/voice-api-client.ts
M infra/gcp/voice-pbx/lib/constants.ts
M packages/contracts/src/voice-agent-tools.ts
```

## 2. F4 之後改到語音產品碼的合併提交

### 2.1 方法

`git log F4..B -- <1.2 的 36 個檔>` 取得 31 筆提交；對每筆執行 `git merge-base --is-ancestor F4 <sha>`（欄 A）與 `git merge-base --is-ancestor <sha> B`（欄 B），退出碼 0 表示成立。「語音檔數」是該提交改到 §1.2 檔案的數目。指定的起點四筆（`8ae09aa83`、`e19389168`、`fb5444538`、`2c8a75117`）都在表內，並無其他遺漏。任務代號取自提交標題。

| # | 提交 | 任務 | PR | A 退出碼 | B 退出碼 | 語音檔數 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `326152de3615179c26911360aaf3758c0da2f017` | DEV-FIX-E3DF1680B922536E | #4288 | 0 | 0 | 2 |
| 2 | `1375502e9ca508bbbec936fb1ad3225f374eb10b` | VOICE-NOT-ARMED-PRESENT-HINT-20261221 | #4290 | 0 | 0 | 1 |
| 3 | `160f85eab5936462e1821223e919651efe01b899` | VOICE-ECHO-BUDGET-CARRYOVER-20261221 | #4292 | 0 | 0 | 2 |
| 4 | `fba311912a2c43e13bf8e09bdd71cbfcb4d32d6b` | VOICE-READBACK-OWNERSHIP-20261221 | #4294 | 0 | 0 | 2 |
| 5 | `69e84a4a42847e793ca2ac577c070b0ac2c82d93` | VOICE-ECHO-PLAYOUT-CLOCK-20261221 | #4293 | 0 | 0 | 2 |
| 6 | `aac01451797ba252a093f7dbc24409a5fe9fc538` | VOICE-CONFIRM-DISCARD-REASK-20261221 | #4296 | 0 | 0 | 2 |
| 7 | `727d227bc625e9f671b22f1cba81362a8cab30e9` | VOICE-AUTH-CHANNEL-PARITY-20261220 | #4285 | 0 | 0 | 11 |
| 8 | `5bd8782a4a6d1dce20651f03349fac1d25660bfc` | VOICE-EMPTY-TURN-NUDGE-20261221 | #4309 | 0 | 0 | 2 |
| 9 | `82332066b1f4432071ae537e6872ee4fb8a4f1b2` | VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222 | #4311 | 0 | 0 | 1 |
| 10 | `29958ee29fa958876fb70a0adf2cd034c6f8f48d` | VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222 | #4313 | 0 | 0 | 1 |
| 11 | `fe4ef08eb81dd37ccc217844f153f3e8f6c6b244` | VOICE-DOMAIN-GUARD-V15-V16-V17-20261220 | #4316 | 0 | 0 | 1 |
| 12 | `73bc604472738c40ca42e8355fb1cad84ecb40f3` | DEV-FIX-45D0C4DEA8E788D7 | #4320 | 0 | 0 | 2 |
| 13 | `26e32dfe430c8ea4d9e8ffc63e0fd63a803124a0` | VOICE-CONFIRM-TERMINAL-STATE-V18-20261220 | #4323 | 0 | 0 | 1 |
| 14 | `96a2a4f82c743c4bc4f6ad39389d717edc820981` | VOICE-READBACK-COMPLETION-NOT-MARKED-20261222 | #4339 | 0 | 0 | 1 |
| 15 | `e5812f630b8f18c9b4e4adc93d095de90efdf63c` | VCS-INTEGRATION-001-DEV-2 | #4360 | 0 | 0 | 1 |
| 16 | `500ec36f72b3d725e8950b5113f76f91de9239cd` | VOICE-LOCATION-SELECT-MISSED-20261223 | #4412 | 0 | 0 | 1 |
| 17 | `b5f3db7cde5bea72c2182a2c9844ae923863f27c` | DEV-FIX-2562AE74E71BC3CB | #4419 | 0 | 0 | 1 |
| 18 | `a3a678b8f9ea8b464b40b252c2f6deb5d0b92f08` | VOICE-LOCATION-REJECT-DEGRADED-20261223 | #4423 | 0 | 0 | 2 |
| 19 | `873a8612697fd347ba0372ae326833d6883478fb` | VOICE-CONFIRM-REJECT-MISHEARD-20261223 | #4413 | 0 | 0 | 3 |
| 20 | `8ae09aa83ddc2dcd81b2d3c6c86f70c801607e63` | DEV-FIX-827AE0DC0283D26A | #4418 | 0 | 0 | 5 |
| 21 | `f34e2f156ef9b293cfe88f11c3314c2d93d7d5cf` | VOICE-LINE-ECHO-MEASURE-20261224 | #4445 | 0 | 0 | 5 |
| 22 | `cd1cd128e4bbe499ac6d2844487ea02c60a00e9a` | DEV-FIX-C949CABDB4A09ADF | #4456 | 0 | 0 | 1 |
| 23 | `e193891683518ffcf4942bb6402f8decdcd9c041` | DEV-FIX-C4D621091E97D3EF | #4459 | 0 | 0 | 3 |
| 24 | `fb5444538ef4490525bcaa9269595d5b4f843b2b` | VOICE-SILENT-CALL-GUARD-20261224 | #4460 | 0 | 0 | 3 |
| 25 | `2c8a75117ed6642ac8354fe6c98c38be945eaec7` | VOICE-READBACK-LENGTH-20261224 | #4453 | 0 | 0 | 3 |
| 26 | `31eb75c8c51fddfe6682a3b5770beeacc2a108be` | DEV-FIX-584B361ED60225F6 | #4457 | 0 | 0 | 2 |
| 27 | `e03681c450d8358426ef91100e564f5b546baf34` | DEV-FIX-2D75E0D230DB1B1A | #4471 | 0 | 0 | 4 |
| 28 | `c2ab0d7c7f4c3a3c7289b1ad0ed2f24e0f7cd4f3` | DEV-FIX-0F4CD98381F6E0FB | #4462 | 0 | 0 | 1 |
| 29 | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | VOICE-CONSENT-GUARD-COVERAGE-20261223 | #4483 | 0 | 0 | 9 |
| 30 | `18da4e967fceafc06821a34615967b912feea07c` | DEV-FIX-EDA0FCE0C519BD02 | #4485 | 0 | 0 | 3 |
| 31 | `2828b84e9970864b3d5ce5013bf9ee9f206fa5f5` | DEV-FIX-326708358C68E410 | #4496 | 0 | 0 | 1 |

結論：31 筆全部是 F4 的後代（A=0）且在 B 內（B=0）。其中 `1e57a5486`（VOICE-CONSENT-GUARD-COVERAGE-20261223）之後只剩 `18da4e967`（DEV-FIX-EDA0FCE0C519BD02）與 `2828b84e9`（DEV-FIX-326708358C68E410）兩筆語音變更。

### 2.2 資料庫遷移

- F4→B 的 `infra/migrations` 只新增 `V0152__driver_push_device_targets.sql`（司機推播，非語音）。
- `V0147__voice_continuous_llm_multi_task.sql` 在 F4 與 B 的 sha256 同為 `07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`（`git diff --exit-code F4 B -- 該檔` exit 0）。
- `V0148__voice_geo_call_budget.sql` sha256 `80cf70cb5ac6b0b958cd8714578ac5137e39198f6861d229285cd531be0df7dd`、`V0151__voice_handoff_reason_capacity.sql` sha256 `e446cbbc07f575709466765fea49caeae3f83d4f4dd74b2123ac1c8eae7d6f21`，F4 與 B 相同。

### 2.3 語音會用到的共用碼提交（路徑不含 `voice`）

§1.1 其餘 100 檔屬 agency、driver-push、owned-mobility、identity、passenger-app 等。其中下列共用碼被語音程式直接呼叫，或語音訂單後續會走到，行為變更不能視為與語音無關（祖先退出碼定義同 §2.1）：

| # | 提交 | 任務／PR | 共用碼 | 與語音的關係 | A | B |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | `615f150a153e9efe2e74fb8494d7a9f4c8192017` | PAX-SMS-PROVIDER-20261009-DEV #4393 | `passenger-app/otp/passenger-otp.service.ts`、`sms-common.ts` | 直接：`voice-identity-otp-delivery.ts:53` 呼叫 `PassengerOtpService.request` | 0 | 0 |
| S2 | `f402f8c909974a5c3656600b3ddecf69242caaee` | DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-12 #4399 | `owned-mobility.service.ts`（首次 proof_pending 後推 proof_required） | 間接：語音訂單的完成行程流程 | 0 | 0 |
| S3 | `6d8cacca458aa99857e47ab8cca0563a99c8b09d` | DEV-FIX-E1E314F04DAFC8BC #4440 | `owned-mobility.service.ts`（派車前登記證到期改用 `driverCredentialExpiryMs`） | 間接：語音訂單的派車資格 | 0 | 0 |
| S4 | `41a4eefeded20da87513d23e611d87ba6a6d12bc` | DRIVER-PUSH-NOTIFICATION-CODE-20261209-DEV-13 #4494 | `owned-mobility.service.ts`（派車後送 `driver.task.offered` 推播） | 間接：語音訂單的派車 | 0 | 0 |

另：`voice-domain-tool-ports.ts:7323`、`:7343` 直接呼叫 `cancelOwnedOrder`（`owned-mobility.service.ts`），其 F4 之後的變更來自 §2.1 表內的 #4323（`26e32dfe4`，VOICE-CONFIRM-TERMINAL-STATE-V18），已在表內，不另列。

此表只收已查到有語音呼叫或後續路徑者（呼叫點以 `grep` 查得，行號依 B）；§1.1 其餘非語音檔本卡未逐檔證明無關，凍結時仍以完整差異為準：只要候選與 F4 之間有任何 apps／packages／infra 差異，F4 的綁定即失效（§1 規則本身）。

## 3. 尚未合併、會改到語音產品碼的任務（盤點當下）

| 任務 | PR／分支 | 候選 SHA | 狀態 | 改到的檔 | 凍結前必須合併？ |
| --- | --- | --- | --- | --- | --- |
| `DEV-FIX-94C8CA3250F52E64` | #4501 `gemini/dev-fix-94c8ca3250f52e64` | `d68b98be5f0c1ec0d423d2ff9262143e11beab91` | 任務 `integrating`；PR 開啟、mergeState BLOCKED | `apps/api/src/modules/voice-booking/voice-media-recording.adapter.ts`、`apps/voice-media-worker/src/recording/sealed-recorder.ts`（外加一個單元測試） | **必須**：改產品碼，錄音證據在掛斷同秒被拒收會影響通話驗收 |
| `DEV-FIX-52E0575172F7A725` | #4505 `gemini/dev-fix-52e0575172f7a725` | `efa3aa993d33f814ab0226f0aa265decfef421ff` | 任務 `integrating`；PR 開啟、mergeState BLOCKED | 只有 `tests/e2e/voice-audio/rtp/README.md`、`pbx-peer-media-start.test.mjs`、`pbx-peer.mjs`（不含 apps／packages／infra） | 不改部署位元組，故不影響「候選＝已部署 SHA」；但 TELEPHONY 探針工具要用，**建議**在 TELEPHONY 開跑前合併，由 Supervisor 決定 |
| `VOICE-UNKNOWN-TOOL-REPLY-20261216` | #4061 | `61d26cab5addcc0ff7cbbfa41e500c099601c842` | 已由 #4063（`65a764ab4cb5`）取代，在 F4 內 | 含語音路徑 | 否 |
| `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211` | #4261（建於 2026-12-21） | `fb2f9e8a78847973dc7f8edc568927d24b16b534` | 已由 #4456（`cd1cd128e4bb`，即 §2.1 #22 `DEV-FIX-C949CABDB4A09ADF`）取代，在 B 內、不在 F4 內 | 含語音路徑 | 否 |
| `DRIVER-OPS-INSTRUCTION-AND-ACTION-RECEIPTS-20261209` | #3956 | `4a20b10712bee2d12803c82eb9a7d176c556dc7f` | 已由 #4047（`4580909b4f6c`）取代，在 F4 內 | 含語音路徑 | 否 |
| `VOICE-W7-REBOOK-RECEIPT-20261212` | #3836 | `ee817450dd02ebb04a0cd61c69f150ce7bfa9c45` | 已由 #3870（`751be49ee2f8`）取代，在 F4 內 | 含語音路徑 | 否 |
| `VOICE-W7-JOURNEY-GEO-PG-20261212`（驗證用組合） | #3819 | `9de025c2f5909cb3a608529091b7bcef34521c1f` | 已由 #3817（`3b504064643d`）取代，在 F4 內 | 含語音路徑 | 否 |
| `UV-PBX-002` | #3540 | `f894849b0b4697ce50fbf9c42a72a4a0ff65c136` | 已由 #3543（`fe1d5fd851af`）取代，在 F4 內 | 含語音路徑 | 否 |
| `UV-PBX-001` | #3508 | `2b66828d9e6ad412c5e1d28ab2e9126743896831` | 已由 #3518（`1335c0de4776`）取代，在 F4 內 | 含語音路徑 | 否 |
| `BUREAU-R08-CALL-COMPLAINT-LINK-DURABLE-ACK-20261025` | #3012 | `9eeaee0ff4210264142d5583129abbc367723618` | 已由 #3014（`a6b66ccb1139`）取代，在 F4 內 | 含語音路徑 | 否 |
| `AUDIT-VOICE-APPLICATION-REGRESSION-20261018` | #2810 | `749ff69b8c28166106b600d6966bc45c1fc44292` | 已由 #2818（`87f5991b956f`）取代，在 F4 內 | 含語音路徑 | 否 |

- 上列 9 個舊 PR 的任務取自看板與 `ai-task-archive.jsonl`，取代關係以 `gh pr view` 與 GitHub compare API 確認（F4 對各取代合併 ahead、behind=0）。本機是淺層歷史，較舊的 6 個取代合併用 `git merge-base --is-ancestor` 會得到 1（查不到，不是沒合併），故須用 GitHub compare。未逐檔比較舊 PR 與取代它的 PR 內容是否完全相同；凍結前不必合併這 9 個，但它們仍開啟，凍結時重查是否有人重啟。

- `#4509`（`promote/v2026.12.24.0`）是自動升版 PR，不是語音修正，不列入。
- 查詢指令見 §6.2。以上狀態是 2026-12-24 查核當下，凍結時須重查。

## 4. F4 證據逐卡失效範圍

依據：F4→B 的語音檔差異（§1.2）與遷移雜湊（§2.2）。F4 的 CI 證據是 run `50826238630`（`CI (integration trunk)`，success），F4 無對應的 deploy-dev run（見 §5）。

| 任務 | 已有的 F4 證據 | 判讀 | 依據 |
| --- | --- | --- | --- |
| `VCS-DBQA-001` | F4 trunk 重跑 `dbqa-v0147.integration.test.ts` 5/5 | **可延續到 schema 層**；服務層行為不延續 | `V0147` 雜湊不變、F4→B 無語音遷移異動（§2.2）。同一測試在 `1e57a5486` 的 run `51549417564` 也是 5 過 0 略過（見 §5.3）。F4 之後有 31 筆提交改到語音檔，另有 §2.3 共用碼提交，服務層行為不由 schema 證據涵蓋 |
| `VCS-INTEGRATION-001` | 無已宣告通過（母卡 §4b） | 無需作廢，但**不得沿用 F4 做通過依據** | native provider、route、`voice-api-client`、PBX admission 皆在 §1.2 異動 |
| `VCS-JOURNEYQA-001` | 無已宣告通過 | 同上；確認、覆誦、同意、地點、轉真人流程的檔案都變了（§2.1），F4 上做過的旅程不可當通過證據 | §1.2 的 `voice-confirmation.service.ts`、`voice-session.service.ts`、`voice-handoff.service.ts` 等 |
| `VCS-TELEPHONY-001` | 無已宣告通過 | 同上；`pbx-gateway`、`external-media-socket`、`stasis-call-controller`、`pbx-agent-leg`、`infra/gcp/voice-pbx/lib/constants.ts` 都異動 | §1.2 |
| `VCS-LANGGEOQA-001` | 無已宣告通過 | 同上；`voice-location.service.ts`、`confirmation-echo-reference.ts`、spoken-consent／readback 相關檔異動 | §1.2 |
| `VCS-RELEASE-001` | 無已宣告通過；F4 無零差異部署（F4 凍結紀錄 §6） | **不可延續**，86 案彙整與回復演練須在下一版本重算 | §5 |

### 4.1 共用碼變更（§2.3）影響的卡

| 提交 | 影響的卡 | 說明 |
| --- | --- | --- |
| S1 #4393 OTP 送出 | `VCS-JOURNEYQA-001`（身分驗證／簡訊 OTP 旅程）、`VCS-INTEGRATION-001`（`voice-identity-otp-delivery` 整合）、`VCS-RELEASE-001` | 語音身分 OTP 直接呼叫已變更的函式，F4 上的 OTP 結果不可沿用 |
| #4323（表內 #13）`cancelOwnedOrder` | `VCS-JOURNEYQA-001`（取消）、`VCS-INTEGRATION-001`、`VCS-RELEASE-001` | `voice-domain-tool-ports.ts` 直接呼叫 |
| S2–S4 #4399／#4440／#4494 `owned-mobility.service.ts` | `VCS-JOURNEYQA-001`（訂位到派車、完成行程）、`VCS-RELEASE-001`（86 案彙整、回復演練） | 語音未直接呼叫，但語音建立的訂單後續派車、完成行程、司機推播會走到；派車資格與推播行為已變 |
| 以上 | `VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001` | 未發現直接呼叫；沿用各自 §4 判讀，仍須在新候選同 SHA 重做 |

### 4.2 F4 的 R03 真 PostgreSQL 證據（凍結紀錄 §5，18 檔 327／327）

F4 同 SHA run `50826238630` 的 R03 回歸 artifact `17449765943` 是 F4 的主要證據。F4 之後服務碼已變更（§1.2、§2.1），這些結果只證明 F4，**必須在新候選同 SHA 重讀，不得沿用**。只有 V0147／V0148／V0151 結構（雜湊不變，§2.2）可延續。逐檔對照（案例數為 F4 實跑；「F4 後相關變更」見 §2.1 提交）：

| 檔（`tests/integration/voice-customer-service/` 之後） | F4 案例 | 對應的卡 | F4 後相關變更 |
| --- | --- | --- | --- |
| `r03-callback-recipient.integration.test.ts` | 14 | `VCS-TELEPHONY-001`、`VCS-JOURNEYQA-001`（回撥） | `voice-handoff.service.ts`、`voice-handoff-queue.repository.ts` |
| `r03-caller-number-admission.integration.test.ts` | 3 | `VCS-TELEPHONY-001`、`VCS-INTEGRATION-001` | `voice-pbx-admission.service.ts`、`pbx-admission-client.ts` |
| `r03-confirm-tx-dispatch.integration.test.ts` | 6 | `VCS-JOURNEYQA-001`、`VCS-INTEGRATION-001` | `voice-confirmation.service.ts`、`voice-domain-tool-ports.ts`、S2–S4 |
| `r03-confirm-utterance-evidence.integration.test.ts` | 98 | `VCS-JOURNEYQA-001`（確認、覆誦） | `voice-confirmation.service.ts`、`voice-session.service.ts`、`voice-command-runner.service.ts` |
| `r03-geo-call-budget.integration.test.ts` | 10 | `VCS-LANGGEOQA-001` | `voice-location.service.ts`、`voice-domain-tool-ports.ts` |
| `r03-geo-ports.integration.test.ts` | 4 | `VCS-LANGGEOQA-001` | 同上 |
| `r03-handoff-enqueue-atomicity-20261217.integration.test.ts` | 12 | `VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`（轉真人） | `voice-handoff.service.ts`、`voice-handoff-queue.repository.ts` |
| `r03-history-order-auth.integration.test.ts` | 10 | `VCS-JOURNEYQA-001`、`VCS-INTEGRATION-001` | `voice-domain-tool-ports.ts`、S1 |
| `r03-natural-recording-consent.integration.test.ts` | 35 | `VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`（錄音同意） | `voice-recording-context.ts`、`spoken-consent.ts`、#4483 |
| `r03-pr3667-reland.integration.test.ts` | 2 | `VCS-INTEGRATION-001` | `voice-domain-tool-ports.ts` |
| `r03-prepare-booking-task-binding-20261216.integration.test.ts` | 14 | `VCS-JOURNEYQA-001` | `voice-domain-tool-ports.ts`、S2–S4 |
| `r03-qualification.integration.test.ts` | 50 | `VCS-JOURNEYQA-001`、`VCS-INTEGRATION-001` | `voice-domain-tool-ports.ts`、S3 |
| `r03-sms-booking-result.integration.test.ts` | 3 | `VCS-JOURNEYQA-001`、`VCS-RELEASE-001` | S1 |
| `voice-r03-geo-ordinary-taxi-pickup-align-20261211.integration.test.ts` | 8 | `VCS-LANGGEOQA-001` | `voice-location.service.ts` |
| `w7-r03-handoff-pending-proof.integration.test.ts` | 16 | `VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001` | `voice-handoff.service.ts` |
| `w7-r03-handoff-recovery.integration.test.ts` | 13 | 同上 | 同上 |
| `w7-r03-journey-geo.integration.test.ts` | 25 | `VCS-JOURNEYQA-001`、`VCS-LANGGEOQA-001` | `voice-location.service.ts`、`voice-session.service.ts` |
| `w7-r03-rebook.integration.test.ts` | 4 | `VCS-JOURNEYQA-001` | `voice-domain-tool-ports.ts`、S2–S4 |

合計 327／327（與凍結紀錄 §5 表一致）。「F4 後相關變更」欄是依檔案主題對應的判讀，不是逐案證明；用途是說明為何不得沿用。新候選的 R03 總數以同 SHA artifact 讀回為準（1e57a5486 為 377／377）。

沒有任何已宣告通過的 F4 證據因此被作廢；失效的是「F4 可作為單一驗收候選」這個前提。`JOURNEYQA`、`TELEPHONY`、`LANGGEOQA` 三項前置與全部外部驗收不變。

## 5. 為什麼不能直接用 F4，與下一版的選法

### 5.1 事實

- F4 `adf35659c0094a012c3c08c027f0d2d5601ea2fe` 取自主幹 CI 通過的提交（run `50826238630`），從未部署。每日發布只取較新的 dev 提交，所以沒有與 F4 零差異的部署。
- 目前最新且完整部署成功的發布版本是 `publish/v2026.12.24.0` = `1e57a54869ea6a17f5418d46a9ce986a2087b65e`：`deploy-dev.yml` run `51560880604`（headSha 相同，`Deploy services`、`Deploy outcome` 等皆 success）；同 SHA 的 `CI (integration trunk)` run `51549417564` success。
- 但 `1e57a5486` 之後 B 內還有 2 筆語音提交（`18da4e967`、`2828b84e9`），且 §3 的 #4501 尚未合併，所以它**不能原樣當作下一版**；僅證明「已部署＋同 SHA CI」這種候選是存在的。

### 5.2 選版條件（全部成立才合格）

1. 候選 SHA 是 `origin/dev` 的祖先。
2. 候選**本身**就是 `deploy-dev.yml` 的 run 的 `headSha`，且該 run **整體 conclusion 為 success**，其 `Deploy services` 與 `Deploy outcome` 也為 success。`Deploy outcome` 設為 `if: always()`（`deploy-dev.yml`），部署後檢查失敗時它仍是 success，所以不能單獨作為依據；整體 failure 的 run 50778152332、51300672200、51027807261、50468025311、50020280092 的這兩個工作都是 success，仍不合格（不採「與候選有差異的部署」，不採 F4 凍結紀錄中被判不合格的 `06dfb32bc` 與 `bdc5955a3` 類型）。
3. 同一 SHA 的 `CI (integration trunk)`（`ci-integ`）成功。
4. 該 run 的 `voice-r03-postgres-<sha>` 與 `voice-customer-service-dbqa-<sha>` artifact 的 `postgres-results.json` 都是 `numPendingTests == 0`、`numTodoTests == 0`、`numFailedTests == 0`、`success == true`，且 R03 總數 > 0、DBQA 至少 5。
5. 候選已含 §3 標為必須的修正（目前是 #4501 / `DEV-FIX-94C8CA3250F52E64`），且 `git diff F4 候選` 的語音差異已逐項納入 §4 的失效判讀。
6. 不改 §1 選版規則的其他要求（reviewer 核准、CI 全綠）。

### 5.3 唯讀核對指令與實跑

在已 `git fetch origin` 的 checkout 下將下列內容存成本機暫存腳本（例如 `/tmp/check.sh`，非 repo 檔案）後執行 `bash /tmp/check.sh <40 字元 SHA>`（內容如下，只呼叫 `git` 與 `gh run list/view/download`；下載的 artifact 放在 `mktemp -d` 並於結束時刪除）。全部通過 exit 0，否則 exit 1。

```bash
#!/usr/bin/env bash
# 唯讀：用法 check.sh <完整40字元SHA>；全部通過 exit 0，否則 exit 1。
set -uo pipefail
R=ajoe734/drts-fleet-platform; C=${1:?need full 40-char SHA}; fail=0
[[ $C =~ ^[0-9a-f]{40}$ ]] || { echo "FAIL not a full SHA"; exit 2; }
ok(){ echo "PASS $*"; }; bad(){ echo "FAIL $*"; fail=1; }
git merge-base --is-ancestor "$C" origin/dev && ok "ancestor-of-origin/dev" || bad "not ancestor of origin/dev"
# 1 deploy-dev：同一 SHA 的 run，conclusion=success，且 Deploy services 與 Deploy outcome 皆 success
dep=$(gh run list -R $R --workflow deploy-dev.yml --limit 100 --json databaseId,headSha,conclusion \
  --jq "[.[]|select(.headSha==\"$C\" and .conclusion==\"success\")][0].databaseId // empty")
if [ -n "$dep" ]; then
  n=$(gh run view "$dep" -R $R --json jobs --jq '[.jobs[]|select((.name=="Deploy services" or .name=="Deploy outcome") and .conclusion=="success")]|length')
  [ "$n" = 2 ] && ok "deploy-dev run $dep headSha==candidate, Deploy services+outcome success" || bad "deploy-dev run $dep jobs incomplete ($n/2)"
else bad "no successful deploy-dev run with headSha==candidate (zero-diff deployment missing)"; fi
# 2 ci-integ（CI (integration trunk)）同一 SHA 成功
ci=$(gh run list -R $R --commit "$C" --json databaseId,name,conclusion --jq '[.[]|select(.name=="CI (integration trunk)" and .conclusion=="success")][0].databaseId // empty')
[ -n "$ci" ] && ok "CI (integration trunk) run $ci success" || bad "no successful CI (integration trunk) run for candidate"
# 3 R03 與 DBQA 真資料庫測試零略過
if [ -n "$ci" ]; then
  t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
  for a in voice-r03-postgres voice-customer-service-dbqa; do
    gh run download "$ci" -R $R -n "$a-$C" -D "$t/$a" >/dev/null 2>&1 || { bad "artifact $a-$C missing"; continue; }
    python3 - "$t/$a/postgres-results.json" "$a" <<'PY' && ok "$a zero skip" || bad "$a has skip/todo/fail"
import json,sys
d=json.load(open(sys.argv[1])); m=5 if 'dbqa' in sys.argv[2] else 1
sys.exit(0 if d['numTotalTests']>=m and d['numPassedTests']==d['numTotalTests'] and d['numPendingTests']==0 and d['numTodoTests']==0 and d['numFailedTests']==0 and d['success'] is True else 1)
PY
  done
fi
exit $fail
```

實跑（環境：本 VM，2026-12-24；`origin/dev` = `b703860a4cb05aeededa9f5f74503afdea917b04`）：

```
== F4（adf35659c0094a012c3c08c027f0d2d5601ea2fe）
PASS ancestor-of-origin/dev
FAIL no successful deploy-dev run with headSha==candidate (zero-diff deployment missing)
PASS CI (integration trunk) run 50826238630 success
PASS voice-r03-postgres zero skip
PASS voice-customer-service-dbqa zero skip
exit=1
== 1e57a54869ea6a17f5418d46a9ce986a2087b65e（對照，非建議）
PASS ancestor-of-origin/dev
PASS deploy-dev run 51560880604 headSha==candidate, Deploy services+outcome success
PASS CI (integration trunk) run 51549417564 success
PASS voice-r03-postgres zero skip
PASS voice-customer-service-dbqa zero skip
exit=0
```

F4 因缺少 headSha 相同的成功部署而不合格（exit 1），證明規則會擋下「只有 CI 沒有部署」的候選。對照 SHA 通過該腳本，但如 §5.1 所述它不含 §3 的必要修正，腳本不檢查條件 5，那一項由 Supervisor 以 §3 與 `git merge-base --is-ancestor <必要修正的合併 SHA> <候選>` 核對。R03 在 `1e57a5486` 的 artifact 讀回為 377／377 通過、0 略過，DBQA 為 5／5、0 略過。

## 6. 給 Supervisor 的重新凍結流程

1. 等 §3 標為必須的修正（目前 #4501）合併進 `dev`，並取其合併 SHA。
2. 等一次**包含它們**的 `deploy-dev.yml` 完整成功。
3. 對該 run 的 headSha 跑 §5.3 腳本，加上條件 5 的祖先核對，全過才安排正式凍結並更新候選文件 §3。
4. 凍結時重查 §3 的 PR 狀態（命令如下）。

### 6.1 查 deploy 與 CI

```bash
gh run list --workflow deploy-dev.yml --limit 10 --json databaseId,headSha,conclusion,createdAt
gh run list --commit <sha> --json databaseId,name,conclusion
```

### 6.2 查必須合併的修正

```bash
gh pr view 4501 --json state,headRefOid,mergeStateStatus
gh pr view 4505 --json state,headRefOid,mergeStateStatus
gh pr list --state open --limit 300 --json number,headRefName,headRefOid,files
```

## 7. 未知項目

- §3 的 9 個舊 PR 與其取代合併的內容是否逐檔相同未比較（§3）。
- B（`b703860a4cb05aeededa9f5f74503afdea917b04`）本身的 CI 與 deploy 狀態未查；選版以 §5.3 對實際候選查驗為準。
- 本卡不證明 §1.1 其餘非語音異動（含 §2.3 以外）對語音行為沒有影響；§2.3 與 §4.1 只收已查到呼叫關係者。
- 條件 2 的腳本以 `headSha` 判斷；手動觸發的 deploy-dev 實際部署 `source_ref`（`deploy-dev.yml:357、515`）可能不同。最近 39 個成功 run 的 artifact 名稱內 SHA 都等於 headSha，目前無誤判案例，但腳本未核對。
