# VOICE-GEMINI-TRANSCRIPTION-DISCONNECT-20261230 — Phase 1 Investigation, PR #4980 Bypass Proof & Controlled A/B/C Probe

- Date: `2026-12-30` (UTC)
- Branch: `gemini2/voice-gemini-transcription-disconnect-20261230` (base `origin/dev` `15cbfa9f8d`)
- Owner: `Gemini2` / Reviewer: `Codex`
- Phase: **Phase 1 (strictly offline — zero live Vertex AI WebSocket connections, zero `apps/**` production changes, zero PR `#4980` edits)**
- Next Gate: Supervisor authorization before running the controlled live Vertex A/B/C probe (max 9 connections, `<= 45s`/connection, hard-coded cap `US$0.15` / `150,000` micros).

---

## 1. Run #37 & #38 Factual Audit and Correlation Boundary

Sources read in the canonical workspace:
- `.local/voice-e2e-live-provider-001-dev-5/run37-rootcause-20261229/README.md`
- `.local/voice-e2e-live-provider-001-dev-5/run38-rootcause-20261229/README.md`
- `.local/voice-e2e-live-provider-001-dev-5/run38-ledger-and-diag-20261230/report.md` §3

Verified facts:
- **Run `#37`** (GitHub Actions `52541053231`, SHA `986faee7be3f5ca367571f9594003f23151cf44d`, `2026-12-29T14:26:11Z`–`14:43:35Z`):
  - Only `B02` executed; ended at `28.07s` with `stall_code: "handoff_wait"`, `run_micros: null`.
  - Cloud Monitoring (`drts-dev-devcc-20260825`): `gemini-live-2.5-flash-native-audio` (`us-central1`) reported `1,435` input / `97` output tokens; `BidiGenerateContent` reported HTTP `200` (2×) and HTTP `500` / gRPC `13` (`INTERNAL`) (1× at `14:43:34Z`).
- **Run `#38`** (GitHub Actions `52623659999`, SHA `be5cc7f69e25937a37ebaffe694777a7b1ed561f`, `2026-12-29T22:04:38Z`–`22:21:28Z`):
  - Only `B02` executed; ended at `26.15s` with `stall_code: "handoff_wait"`, `budget_stop: true`, `run_micros: null`.
  - `socket_lifecycle`: `socket 1` opened at `6,685ms`, ready at `6,792ms`, closed at `27,428ms` with **`close_code: 1011`** (`usage_events: 1`, `1,387` in + `47` out = `4,725` micros). `socket 2` opened at `27,692ms`, ready at `27,793ms`, closed at `27,825ms` (`close_code: 1000`, `usage_events: 0`) → `request_handoff(by: "provider_lost")`.
  - Cloud Monitoring: `1,387` input / `47` output tokens; HTTP `200` (1×) and HTTP `500` / gRPC `13` (`INTERNAL`) (1× at `22:21:34Z`).

> **Fact boundary (not yet proven causal)**: Both Run `#37` and Run `#38` closed with WebSocket `1011` / gRPC `13` (`INTERNAL`) ~27–28s after Turn 2 (`dropoff`). While `#4946` (`cd7196237f`) enabled main-dialogue `inputAudioTranscription: {}` before Run `#37` (0/36 before vs 2/2 after), **this is currently temporal correlation only**: `#4920` (idle-clock RTP pacing), `#4902` (confirmation gate), and `#4946`'s prompt/schema guidance (`TIMING_MODE_GUIDANCE`, `BookingTimingIntentTracker`) also landed between Run `#36` and Run `#37`.

---

## 2. Why Draft PR #4980 Cannot Be Merged As-Is

Inspected PR `#4980` (`fix/voice-gemini-live-main-transcription-1011-20261229`, head `4ea80cb3298b05591d16fb7d5f95f6275d7d688e`, untouched):
- PR `#4980` adds `enableMainDialogueInputTranscription?: boolean` defaulting to `false` in `GeminiLiveSessionOptions`, omitting `inputAudioTranscription` from the main dialogue `setup` frame while keeping it on isolated confirmation sockets.
- No production caller (`apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts` or anywhere else) sets `enableMainDialogueInputTranscription: true`.
- Therefore, under PR `#4980`, Vertex AI emits **no `serverContent.inputTranscription`** on the Gemini main dialogue socket, leaving `BookingTimingIntentTracker` completely blind and disabling all `#4946` R1–R4 protections without disclosing that regression in the PR description.
- PR `#4980`'s updated `baseline-repro.test.ts` masked this defect by manually injecting a fake `serverContent.inputTranscription` frame into the mock transport even when `setup.inputAudioTranscription` was `undefined`.

Offline proof added in this branch: [`pr4980-bypass-repro.test.ts`](./pr4980-bypass-repro.test.ts) (3/3 passed):
1. **PR `#4980` bypass**: Realistic mock Vertex transport strips main-dialogue `setup.inputAudioTranscription` and suppresses `inputTranscription` when omitted. Caller requests a reservation for tomorrow; model emits `prepare_booking(timing.mode="on_demand")`. Result: `tool_proposal` **is emitted** (1 proposal, 0 `needs_input` tool responses) — R1–R4 completely bypassed.
2. **Current `dev` baseline**: With `setup.inputAudioTranscription: {}` sent and `inputTranscription` emitted, `prepare_booking(on_demand)` is **blocked** (0 proposals, 1 `toolResponse` with `outcome: "needs_input"`, `reason: "timing_mode_mismatch"`, `action_required: TIMING_MODE_MISMATCH_CLARIFICATION_ACTION`).
3. **Production composition check**: `composeNativeVoiceDuplexSessionFactoryForProvider("gemini_live", ...)` passes no opt-in transcription flag and relies on `GeminiLiveDuplexSession` sending `inputAudioTranscription: {}` by default.

---

## 3. Official Vertex AI Live API Documentation Audit (Looked up `2026-12-30`)

| Source URL | Page Last Updated | Key Findings for `gemini-live-2.5-flash-native-audio` (`v1beta1`) |
| --- | --- | --- |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live` | `2026-12-25 UTC` | `BidiGenerateContentSetup.input_audio_transcription` accepts `AudioTranscriptionConfig` with optional `language_codes[]` (BCP-47 hints; empty/omitted = auto-detect), `custom_vocabulary[]`, and `mode` (`VERBATIM` \| `SMART`; defaults to `VERBATIM`). `adaptation_phrases[]` and `language_config` (`language_auto`/`language_hints`) are deprecated. Server emits `BidiGenerateContentServerContent.input_transcription` (`Transcription { text, finished }`), documented as independent of model turn ordering. |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/start-manage-session` | Retrieved `2026-12-30` | Conversational models (`gemini-live-2.5-flash-native-audio`, `gemini-3.8-live`) accept only `AUDIO` in `response_modalities` (`TEXT` returns `INVALID_ARGUMENT`). `language_codes` hints reduce wrong-language detection on short prompts. Audio-only sessions limited to 15 min without context window compression; WebSocket connection lifetime ~10 min; default 1,000 concurrent sessions. |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/configure-language-voice` | `2026-12-23 UTC` | Base 24 languages supported across all Live API models do **not** list Mandarin Chinese. `cmn` (Chinese, Mandarin) is listed under "Additional languages supported by Gemini 3.8 Live (`gemini-3.8-live`)". (Note: repository `policy.mjs` records Run `#30` showing `gemini-live-2.5-flash-native-audio` accepted `languageCodes: ["cmn"]` on isolated confirmation sockets.) |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini/2-5-flash-live-api` | Retrieved `2026-12-30` | Model ID `gemini-live-2.5-flash-native-audio`: 128K context, 64K max output tokens, 1,000 concurrent sessions, raw 16-bit PCM 16 kHz LE input / 24 kHz LE output, Function calling supported, Thinking not supported. Notes enhanced transcription with optional language hints. |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/release-notes` | Retrieved `2026-12-30` | No official known issue or release note entry attributes WebSocket `1011` (`INTERNAL`) disconnects to `inputAudioTranscription`. (Public developer reports on `ai.google.dev` / GitHub document intermittent `1011` mid-turn/function-calling disconnects without linking them specifically to `inputAudioTranscription`.) |

**Setup compliance verdict** (`apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`, lines 604–634):
- **Conforms** to Vertex `v1beta1` `BidiGenerateContentSetup`: `model` resource name, `generationConfig.responseModalities: ["AUDIO"]`, `prebuiltVoiceConfig.voiceName`, `systemInstruction.parts[].text`, `inputAudioTranscription: {}`, and `tools[0].functionDeclarations` with `parametersJsonSchema`.
- Potential language-hint variable worth testing in the controlled probe: `inputAudioTranscription: { languageCodes: ["cmn"] }` (added as Group 3).

---

## 4. Minimal Controlled A/B/C Probe Design (Not Yet Executed Live)

Implementation: [`transcription-ab-probe.ts`](./transcription-ab-probe.ts) | Stub tests: [`transcription-ab-probe.test.ts`](./transcription-ab-probe.test.ts)

### Experimental Groups (3 groups × 3 attempts = max 9 connections)
Every connection uses the real `GeminiLiveDuplexSession` (identical model, voice `Aoede`, `systemInstruction`, `tools`, and PCM16 upsampling) and identical synthetic caller audio. ONLY `setup.inputAudioTranscription` differs:
1. `no_transcription`: `inputAudioTranscription` omitted.
2. `transcription_auto`: `inputAudioTranscription: {}` (current `dev` baseline).
3. `transcription_cmn`: `inputAudioTranscription: { languageCodes: ["cmn"] }` (explicit Mandarin hint).

### Fixed Checked-In Synthetic Caller Audio Fixtures
From `tests/fixtures/voice-audio-e2e/seeds/` (with 50 frames = `1,000ms` of `0xff` μ-law trailing silence appended per turn by default for Vertex automatic VAD):

| Turn | Fixture | Bytes | Speech Duration | SHA-256 |
| --- | --- | --- | --- | --- |
| 1 | `l01-booking-correction.ulaw` | `66,080` | `8,260ms` (413 frames) | `215cb6f6964772b1853bd670422f11a2c689bebfdd301f13fb26c8e4d77d09db` |
| 2 | `l01-pickup.ulaw` | `37,920` | `4,740ms` (237 frames) | `476ddba530266becd40509718f194983da704fcfc35566faac188456360e712b` |
| 3 | `l01-booking-confirm-kokoro.ulaw` | `24,480` | `3,060ms` (153 frames) | `a74c47f0dadf7c3272a71f7eae42c6f9414d14eca1d1f1a18a4d17f830c26019` |

Total speech: `16.06s` (+ `3.0s` trailing silence = `19.06s`), leaving `~26s` for model replies within the `45s` per-connection limit.

### Hard-Coded Safety Limits & Cost Estimate
- `MAX_TOTAL_CONNECTIONS = 9`, `MAX_RUNS_PER_GROUP = 3`, `MAX_CONNECTION_DURATION_MS = 45_000`.
- `MAX_TOTAL_BUDGET_USD = 0.15` (`MAX_TOTAL_BUDGET_MICROS = 150_000`).
- `UNMETERED_CONNECTION_UPPER_BOUND_MICROS = 15_000`, `NEXT_CONNECTION_RESERVE_MICROS = 15_000` (checked pre-flight before every connection).
- Per-turn `usageMetadata` events are **summed** (matching `policy.mjs` conservative pricing at `$3/1M` audio input, `$12/1M` audio output). If `priorCostMicros + sumMeteredMicros >= budgetCapMicros`, the active socket terminates immediately (`outcome: "budget_stop"`).
- No booking creation, no external API: any `tool_proposal` receives a strictly local non-mutating `needs_input` stub response.
- Fail-closed live gate `assertLiveProbeAuthorized()` requires both `VOICE_GEMINI_AB_LIVE_AUTHORIZED=1` and non-empty `VOICE_GEMINI_AB_SUPERVISOR_APPROVAL_REF`, pinned to `drts-dev-devcc-20260825` / `us-central1` / `gemini-live-2.5-flash-native-audio`.
- Privacy invariant: report captures only counts, close codes, durations, token sums, micros, and fixture SHA-256 digests — never transcripts, audio bytes, or phone numbers.
- **Estimated live cost (9 connections)**: **`US$0.05–$0.11`** (`~$0.005` per `1011`-dropped connection based on Run `#37`/`#38` measured `4,725–5,469` micros; `~$0.010–$0.015` per 3-turn connection). Hard-coded ceiling: **`US$0.15`**.

---

## 5. Verification Matrix (`AI_COLLABORATION_GUIDE.md` §0.7)

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| Run `#37`/`#38` 事實核查與相關性邊界 | `.local/voice-e2e-live-provider-001-dev-5/{run37-rootcause-20261229,run38-rootcause-20261229,run38-ledger-and-diag-20261230}` | 記錄第 37、38 次均於 ~27–28s 以 `1011` / gRPC `13` 關閉，明列與 `#4946` 僅具時間相關性 | 本文件 §1（唯讀查核） | 尚待實測對照組確認因果 |
| 草稿 `#4980` 失效離線重現 | `tests/unit/voice-gemini-transcription-disconnect-20261230/pr4980-bypass-repro.test.ts` | `#4980` 設定放行 `prepare_booking(on_demand)`（1 proposal, 0 `needs_input`）；現行 `dev` 阻擋（0 proposal, 1 `needs_input`）；production composition 未傳 opt-in flag | `pnpm exec vitest run --no-cache tests/unit/voice-gemini-transcription-disconnect-20261230` → exit `0`（2/2 files, 12/12 passed, `10.71s`） | 未修改 `apps/**` 或 `#4980` 分支 |
| 官方 Vertex AI Live 文件查核 | §3 五筆官方網址（查閱日期 `2026-12-30`） | 確認現行 `setup` 符合 `v1beta1` 規格；基礎 24 語未列中文，`cmn` 列於 3.8 Live；無官方已知問題連結 `1011` 與 `inputAudioTranscription` | `curl` 擷取官方文件與 `search_web` | 實機行為待放行後驗證 |
| 最小對照探針（替身驗證） | `transcription-ab-probe.ts`, `transcription-ab-probe.test.ts` | 驗證組別隔離、音訊一致性、預設 50 幀尾隨靜音、`1011` 即停、45s逾時、超限拒絕、盤中與預檢預算停止、隱私與 live-auth gate | 同上 `vitest`（12/12 passed）；`pnpm exec eslint --max-warnings=0 tests/unit/voice-gemini-transcription-disconnect-20261230` → exit `0`（0 errors, 0 warnings） | **尚未連線真實 Vertex AI**，待 Supervisor 放行 |
| R1–R4 既有回歸未受影響 | `tests/unit/voice-reservation-mode-mismatch-20261229/**`（未修改） | `load average ~51.6` / 8 vCPU 下預設 5s timeout 曾導致 `booking-timing-intent.test.ts` 2 項超時（`5400ms`, `17137ms`；另 76/78 通過）；以 `--testTimeout=60000` 單獨重跑全過 | `pnpm exec vitest run --no-cache --testTimeout=60000 tests/unit/voice-reservation-mode-mismatch-20261229/booking-timing-intent.test.ts` → exit `0`（27/27 passed, `11.10s`） | 屬高負載測試時限裕度，未修改既有測試 |
| Worker 套件建置 | `apps/voice-media-worker`（未修改） | 建置通過 | `pnpm --filter @drts/voice-media-worker build` → exit `0` | 無 |
| Phase 2 實測對照與產品修法 | 待放行 | Pending Supervisor approval | 待 Supervisor 放行後執行並依 (a)/(b)/(c) 決定修法 | 不得在未裁定前關閉轉錄 |
