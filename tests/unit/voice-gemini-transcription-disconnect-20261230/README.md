# VOICE-GEMINI-TRANSCRIPTION-DISCONNECT-20261230 — N1–N5 Non-Transcript Guard, #4980 Regression & Out-of-Scope Test Audit

- Date: `2026-12-30` (UTC)
- Branch: `gemini2/voice-gemini-transcription-disconnect-20261230` (started from `7a1085a1ce67bd354a42a921ae16b93ccbd8ff85`, merged `origin/dev` `36d34e0b93` incl. `#4980` `6712b870cc` and `#4990` `222ce04213`)
- Owner: `Gemini2` / Reviewer: `Codex`
- Standalone probe removed: `transcription-ab-probe.ts` and `transcription-ab-probe.test.ts` deleted per Supervisor ruling (`2026-12-30 06:3xZ`).
- External gate: **zero live provider connections**, **zero paid workflows**, **no deploy/publish**, **no edits to `native-voice-route.ts` or any file outside `write_scopes`**.

---

## 1. Run #37, #38 & #39 Factual Audit and Correlation Boundary

Sources read in the canonical workspace:

- `.local/voice-e2e-live-provider-001-dev-5/run37-rootcause-20261229/README.md`
- `.local/voice-e2e-live-provider-001-dev-5/run38-rootcause-20261229/README.md`
- `.local/voice-e2e-live-provider-001-dev-5/run38-ledger-and-diag-20261230/report.md` §3
- `.local/voice-e2e-live-provider-001-dev-5/run39-live-20261230/full-booking-52695720666-bfc5fa45a53df4ae28426af171048aef9e2f665b/receipt.json` (sha256 `4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502`)
- `.local/voice-e2e-continuation-20261230/live/39/receipt-summary.json`
- `.local/voice-e2e-continuation-20261230/live/merged-4980.md` & `timing-39.json`

Verified facts:

- **Run `#37`** (GitHub Actions `52541053231`, SHA `986faee7be3f5ca367571f9594003f23151cf44d`, `2026-12-29T14:26:11Z`–`14:43:35Z`):
  - Only `B02` executed; ended at `28.07s` with `stall_code: "handoff_wait"`, `run_micros: null`.
  - Cloud Monitoring (`drts-dev-devcc-20260825`): `gemini-live-2.5-flash-native-audio` (`us-central1`) reported `1,435` input / `97` output tokens; `BidiGenerateContent` reported HTTP `200` (2×) and HTTP `500` / gRPC `13` (`INTERNAL`) (1× at `14:43:34Z`).
- **Run `#38`** (GitHub Actions `52623659999`, SHA `be5cc7f69e25937a37ebaffe694777a7b1ed561f`, `2026-12-29T22:04:38Z`–`22:21:28Z`):
  - Only `B02` executed; ended at `26.15s` with `stall_code: "handoff_wait"`, `budget_stop: true`, `run_micros: null`.
  - `socket_lifecycle`: `socket 1` opened at `6,685ms`, ready at `6,792ms`, closed at `27,428ms` with **`close_code: 1011`** (`usage_events: 1`, `1,387` in + `47` out = `4,725` micros). `socket 2` opened at `27,692ms`, ready at `27,793ms`, closed at `27,825ms` (`close_code: 1000`, `usage_events: 0`) → `request_handoff(by: "provider_lost")`.
  - Cloud Monitoring: `1,387` input / `47` output tokens; HTTP `200` (1×) and HTTP `500` / gRPC `13` (`INTERNAL`) (1× at `22:21:34Z`).
- **Run `#39`** (GitHub Actions `52695720666`, SHA `bfc5fa45a53df4ae28426af171048aef9e2f665b`, includes merged `#4980`, receipt sha256 `4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502`):
  - Ran `full_booking` on `B02` with default main-dialogue `inputAudioTranscription` omitted.
  - Dialogue socket stayed open `177.8s` (opened `6,649ms`, closed `177,839ms`, `close_code: 1000`, `24` usage events); confirmation socket closed `1000` (`1` usage event). **Zero `1011` closures observed.**
  - `B02` still misprepared as `on_demand`, was rejected by caller, and ended at `branch_limit` (`elapsed_ms: 175995`, all 10 mutation counts `0`, `cost_micros: 396101`). Receipt instrumentation observes confirmation transcripts only, not main-dialogue transcripts.

> **Fact boundary (correlation only — NOT proven causal)**: Runs `#36` and `#39` (main-dialogue `inputAudioTranscription` omitted) did not hit `1011`, while Runs `#37` and `#38` (enabled) hit `1011` / gRPC `13` (`INTERNAL`) ~27–28s after Turn 2. Because `#4920`, `#4902`, and `#4946`'s prompt/tool changes landed in the same window and Run `#39` was a full booking call rather than a controlled A/B/C test, **this remains temporal/observational correlation only, not proven causality**.

---

## 2. PR #4980 Bypass Analysis (Now Fixed by N1–N5)

PR `#4980` (`6712b870cc`, kept merged per Supervisor ruling) omitted `inputAudioTranscription` on Gemini main-dialogue setups by default (`enableMainDialogueInputTranscription?: boolean`, default `false`). Because no production caller enabled that flag, `BookingTimingIntentTracker` received zero main-dialogue transcripts and R1–R4 were completely bypassed on Gemini Live:

- On `7a1085a1ce`, `pr4980-bypass-repro.test.ts` reproduced this offline (realistic Vertex mock suppressing `inputTranscription` when omitted → `1` `tool_proposal` for `on_demand`, `0` `needs_input`).
- In this branch, `pr4980-bypass-repro.test.ts` is updated into a passing regression test verifying:
  1. Default Gemini setup omits `inputAudioTranscription` and **blocks** `prepare_booking(on_demand)` via N1 (`0` proposals, `1` `needs_input` with `reason: "timing_mode_mismatch"`).
  2. Opt-in `enableMainDialogueInputTranscription: true` sends `inputAudioTranscription: {}` and keeps R1–R4 active (`expected_mode: "scheduled"`).
  3. Production composition (`composeNativeVoiceDuplexSessionFactoryForProvider("gemini_live", ...)`) omits main-dialogue transcription, blocks unasked `on_demand` via N1, and keeps `inputAudioTranscription: {}` enabled on isolated confirmation sockets.

---

## 3. Official Vertex AI Live API Documentation Audit (Looked up `2026-12-30`)

| Source URL                                                                                     | Page Last Updated      | Key Findings for `gemini-live-2.5-flash-native-audio` (`v1beta1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/model-reference/multimodal-live`   | `2026-12-25 UTC`       | `BidiGenerateContentSetup.input_audio_transcription` accepts `AudioTranscriptionConfig` with optional `language_codes[]` (BCP-47 hints; empty/omitted = auto-detect), `custom_vocabulary[]`, and `mode` (`VERBATIM` \| `SMART`; defaults to `VERBATIM`). `adaptation_phrases[]` and `language_config` (`language_auto`/`language_hints`) are deprecated. Server emits `BidiGenerateContentServerContent.input_transcription` (`Transcription { text, finished }`), documented as independent of model turn ordering. |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/start-manage-session`     | Retrieved `2026-12-30` | Conversational models (`gemini-live-2.5-flash-native-audio`, `gemini-3.8-live`) accept only `AUDIO` in `response_modalities` (`TEXT` returns `INVALID_ARGUMENT`). `language_codes` hints reduce wrong-language detection on short prompts. Audio-only sessions limited to 15 min without context window compression; WebSocket connection lifetime ~10 min; default 1,000 concurrent sessions.                                                                                                                       |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/configure-language-voice` | `2026-12-23 UTC`       | Base 24 languages supported across all Live API models do **not** list Mandarin Chinese. `cmn` (Chinese, Mandarin) is listed under "Additional languages supported by Gemini 3.8 Live (`gemini-3.8-live`)". (Note: repository `policy.mjs` records Run `#30` showing `gemini-live-2.5-flash-native-audio` accepted `languageCodes: ["cmn"]` on isolated confirmation sockets.)                                                                                                                                       |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/models/gemini/2-5-flash-live-api`  | Retrieved `2026-12-30` | Model ID `gemini-live-2.5-flash-native-audio`: 128K context, 64K max output tokens, 1,000 concurrent sessions, raw 16-bit PCM 16 kHz LE input / 24 kHz LE output, Function calling supported, Thinking not supported. Notes enhanced transcription with optional language hints.                                                                                                                                                                                                                                     |
| `https://docs.cloud.google.com/vertex-ai/generative-ai/docs/release-notes`                     | Retrieved `2026-12-30` | No official known issue or release note entry attributes WebSocket `1011` (`INTERNAL`) disconnects to `inputAudioTranscription`. (Public developer reports on `ai.google.dev` / GitHub document intermittent `1011` mid-turn/function-calling disconnects without linking them specifically to `inputAudioTranscription`.)                                                                                                                                                                                           |

**Setup compliance verdict** (`apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`):

- **Conforms** to Vertex `v1beta1` `BidiGenerateContentSetup`: `model` resource name, `generationConfig.responseModalities: ["AUDIO"]`, `prebuiltVoiceConfig.voiceName`, `systemInstruction.parts[].text`, optional `inputAudioTranscription: {}` (always enabled on isolated confirmation sockets, opt-in on main dialogue), and `tools[0].functionDeclarations` with `parametersJsonSchema`.

---

## 4. N1–N5 Non-Transcript Guard Design

Files touched under `apps/`:

- `apps/voice-media-worker/src/providers/native-voice/booking-timing-intent.ts` (**+2/-2 lines only**): exported existing `TIMING_MODE_MISMATCH_ERROR_MESSAGE` and `TIMING_MODE_MISMATCH_ESCALATION_ERROR_MESSAGE` so `native-booking-observer.mjs` allowlists remain byte-for-byte satisfied with zero growth in `booking-timing-intent.ts`.
- `apps/voice-media-worker/src/providers/native-voice/immediate-booking-question.ts` (**new small module**): `ImmediateBookingQuestionGuard` state machine (`idle` → `awaiting_audio` → `awaiting_caller` → `ready`):
  - **N1**: Without a completed ask cycle (`phase !== "ready"`), `prepare_booking(on_demand)` returns `needs_input` (`reason: "timing_mode_mismatch"`, `requested_mode: "on_demand"`, no `expected_mode`, exact R1–R4 messages/actions), zero proposal, zero execution.
  - **N2**: Requires strict ordering: `needs_input` sent → non-empty model PCM audio played (excluding empty `parts`, `< 3` samples, all-zero silent PCM, muted turns, isolated confirmation audio, and audio in the same wire message as the blocked `toolCall`) → subsequent caller speech onset (non-silent frame via route's echo-gated `holdEmptyTurnNudge()` hook when attached, or direct PCM RMS `>= 400` in standalone session usage; never triggered by `muteCurrentTurn()`, `interrupted`, `resumeEmptyTurnNudge()`, or `sink.clear()` without a preceding non-silent frame).
  - **N3**: `prepare_booking(scheduled)` (otherwise unaffected), `respond_to_confirmation` with `decision_status` `"rejected"` or `"corrected"` (via `relayConfirmationResult`, `submitToolResult`, or `sendToolResponse`), and `disconnect()`/`reconnect()` clear the ask record (`phase = "idle"`) while preserving call-wide `clarificationCount` for N4. `terminate()` resets everything.
  - **N4**: After 3 clarifications separated by model audio in one call, returns `clarification_count: 3`, `escalation_recommended: true`, `suggested_next_actions: ["prepare_booking", "request_handoff"]`, and `TIMING_MODE_MISMATCH_ESCALATION_ACTION` while continuing to block `on_demand`.
- `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts` (**+122/-22 lines**): wires `ImmediateBookingQuestionGuard` when `!enableMainDialogueInputTranscription`, and routes transcripts + `BookingTimingIntentTracker` (R1–R4) when `enableMainDialogueInputTranscription === true` (**N5**). OpenAI Realtime stays strictly on R1–R4. `native-voice-route.ts` is untouched.
- Privacy invariant: guard snapshots and responses carry only fixed enums, booleans, counts, and constant instructions — never transcripts, audio bytes, or phone numbers.

---

## 5. Verification Matrix (`AI_COLLABORATION_GUIDE.md` §0.7)

| Finding／驗收項                                                         | 原始碼依據與修改位置                                                                                                                                                                                                        | 舊版重現 → 修正版結果                                                                                                                                                               | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                   | 未驗項與具體限制                                                         |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Run `#37`/`#38`/`#39` 事實核查與相關性邊界                              | §1 五筆 `.local` 證據檔（含 Run `#39` receipt sha256 `4037e773...`）                                                                                                                                                        | Run `#36`/`#39` 關閉未見 `1011`，Run `#37`/`#38` 均 `1011` / gRPC `13`；明列僅屬相關證據、未證實因果                                                                                | 唯讀查核                                                                                                                                                                                                           | 未執行新的付費或真實連線測試                                             |
| `#4980` 失效重現轉回歸                                                  | `tests/unit/voice-gemini-transcription-disconnect-20261230/pr4980-bypass-repro.test.ts`                                                                                                                                     | `7a1085a1ce` 放行 `on_demand`（1 proposal, 0 `needs_input`）→ 本分支阻擋（0 proposal, 1 `needs_input`）；opt-in 保留 R1–R4；production composition 預設 N1 且隔離確認仍開啟轉錄     | `timeout 180 pnpm exec vitest run --no-cache --testTimeout=60000 tests/unit/voice-gemini-transcription-disconnect-20261230 tests/unit/voice-reservation-mode-mismatch-20261229` → exit `0`（6/6 檔，87/87 passed） | 離線替身（不送未要求之轉錄）                                             |
| N1–N5 完整反例與對照（Unit、雙家 session、正式 `NativeVoiceCallRoute`） | `immediate-booking-question.ts`, `gemini-live-duplex-session.ts`, `immediate-booking-question.test.ts`, `tests/unit/voice-reservation-mode-mismatch-20261229/{baseline-repro,provider-sessions,native-voice-route}.test.ts` | 涵蓋連送兩次、無/空/全零/同訊息音訊、無發話/靜音/中斷/`sink.clear()`、重連、`scheduled`、拒絕與更正覆誦、N4 三次升級、N5 OpenAI 與 opt-in Gemini（含 `timing-39` 時序對照）與無 PII | 同上 Vitest（87/87 passed）；`pnpm --filter @drts/voice-media-worker typecheck` pass；`build` pass；`eslint --max-warnings=0` pass；`prettier --check` & `git diff --check`（格式化後複驗結果見下輪記錄）          | `native-voice-route.ts` 未改動                                           |
| 獨立 A/B 探針移除                                                       | `git rm tests/unit/voice-gemini-transcription-disconnect-20261230/transcription-ab-probe.{ts,test.ts}`                                                                                                                      | 已移除第二套付費入口與其測試                                                                                                                                                        | `git status` 確認已刪除                                                                                                                                                                                            | 無                                                                       |
| `booking-timing-intent.ts` 未明顯變大                                   | `apps/voice-media-worker/src/providers/native-voice/booking-timing-intent.ts`                                                                                                                                               | 僅 +2/-2 行匯出既有錯誤訊息常數                                                                                                                                                     | `git diff --stat -- apps/`                                                                                                                                                                                         | 無                                                                       |
| **既有範圍外 CI 測試稽核（阻礙項）**                                    | 見 §6（**未修改任何範圍外檔案**）                                                                                                                                                                                           | 預設 `GeminiLiveDuplexSession` 首輪裸送 `prepare_booking(on_demand)` 的 6 個單元測試檔實測失敗（另 2 個 e2e `.mjs` 檔靜態確認同模式）                                               | 見 §6 明細                                                                                                                                                                                                         | **需 Supervisor 擴充 `write_scopes` 後更新這些既有測試，否則 CI 會失敗** |

---

## 6. Out-of-Scope CI Test Audit (Read-Only — `write_scopes` Expansion Required)

Because N1 intentionally blocks unasked first-turn `prepare_booking(on_demand)` on default `GeminiLiveDuplexSession`, existing out-of-scope tests that send bare turn-1 `prepare_booking(on_demand)` without completing the N1–N2 ask/audio/caller handshake (or opting into `enableMainDialogueInputTranscription: true`) fail as recorded below. **None of these files were edited.**

### Empirically failing unit test files (6 files)

1. `tests/unit/voice-customer-service/gemini.test.ts` — **1 failed / 11** (`prefixes every tool call id with the current connection generation and rejects a reply sent under a stale generation after reconnect`).
2. `tests/unit/voice-agent-tool-schema-parity-20261215/providers.test.ts` — **1 failed / 78** (`validates prepare_booking case 4 and returns safe guidance once`).
3. `tests/unit/voice-clock-and-cancel-preview-20261225/voice-clock-and-cancel-preview.test.ts` — **1 failed / 9** (`keeps prepare_booking and prepare_booking_change readback_instruction verbatim while omitting instruction on rejected cancellation`).
4. `tests/unit/voice-gemini-location-ref-recovery-20261229/location-ref-recovery.test.ts` — **1 failed** (`delivers the search step on the Gemini wire and rejects a fabricated proposal (S4)`).
5. `tests/unit/voice-native-sip-gcp/uv-native-004.test.ts` — **3 failed / 75** (`passes typed tool proposals, rejects canceled IDs, and returns only matching responses`; `fences cancellation and reconnect, rejecting stale responses and buffered audio`; `collects real adapter-event metrics over the identical 30-case holdout...` — `captureGeminiToolResponses.length` `61 < 90`).
6. `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts` — **16 failed / 16 executed** (`-t "prepare_booking"`, 301 skipped), all returning N1 `needs_input` (`reason: "timing_mode_mismatch"`, `requested_mode: "on_demand"`).

### Statically confirmed e2e offline test files (2 files)

Could not execute locally in this turn because `@drts/contracts` build timed out at 180s under VM load (`MODULE_NOT_FOUND: @drts/contracts/dist/index.js`). Static inspection confirms both test helpers send bare turn-1 `prepare_booking(on_demand)` on default `GeminiLiveDuplexSession`:

7. `tests/e2e/voice-audio/provider/native-booking-observer.test.mjs` (`mainTools: "booking"` and inline `prepare_booking` loops around lines 342–365, 2945, 4321).
8. `tests/e2e/voice-audio/provider/native-booking-tools.test.mjs` (`mainTools: "booking"` around lines 189–211).

### Verified unaffected out-of-scope file

- `tests/unit/voice-confirmation-model-misbehaviour-20261222/confirmation-model-misbehaviour.test.ts` — **27/27 passed** (no scope expansion needed).
