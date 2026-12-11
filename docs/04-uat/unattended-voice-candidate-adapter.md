# Unattended Voice Candidate Adapter: OpenAI Realtime Single Candidate Selection & Fair Comparison Report

- **Task ID**: `UV-EXEC-026`
- **Workstream**: `native-voice-comparison`
- **Phase**: `unattended-voice-booking-20260906`
- **Owner**: `Gemini`
- **Reviewer**: `Codex2`
- **Associated Requirements**: `UV-FR-003`, `UV-FR-007`, `UV-FR-010`, `UV-FR-011`, `UV-FR-031`
- **Acceptance Criterion**: `UV-AC-033`
- **Date**: `2026-09-10`

---

## 1. Single Candidate Selection Record (`single_candidate_selection_record`)

### 1.1 Candidate Selection & Rationale

In strict compliance with System Design (SD) §14.1 and the task brief instructions ("依 SD §14 從已列 OpenAI Realtime/Gemini Live 等原生語音候選挑一個具可查文件接口的最小對照 adapter。以同一工具/proof/transaction gate 跑 fixture；不擴張成全供應商/全部編排框架同時實作，正式帳號門檻在027/028"), **OpenAI Realtime** was selected as the sole candidate adapter for this fair comparison:

| Attribute            | Specification                                           | Justification & Architectural Alignment                                                             |
| :------------------- | :------------------------------------------------------ | :-------------------------------------------------------------------------------------------------- |
| **Candidate ID**     | `openai_realtime`                                       | Pinned candidate key in `models-profiles.json` and evaluation harness.                              |
| **Provider**         | `openai`                                                | Primary commercial native speech-to-speech provider candidate.                                      |
| **Model ID**         | `gpt-4o-realtime-preview-2024-12-17`                    | Documented OpenAI Realtime model snapshot with stable function calling.                             |
| **Protocol Version** | `v1`                                                    | Bidirectional WebSocket `/v1/realtime` client/server wire protocol.                                 |
| **Telephony Codec**  | G.711u (`g711_ulaw`, 8,000 Hz, 1 channel, 20ms framing) | Natively matches carrier CTI / SIP trunk audio format, eliminating multi-stage transcoding bridges. |
| **Voice Persona**    | `shimmer`                                               | Documented female voice profile for Mandarin telephony service.                                     |
| **Turn Detection**   | `server_vad` (threshold: 0.5, silence: 300ms)           | Low-latency server-side voice activity detection.                                                   |

### 1.2 Comparison Against Alternative Candidates

While Gemini Live (`gemini-2.0-flash-exp`) is also listed in SD §14 as an alternative candidate, OpenAI Realtime was selected for this minimal fair comparison adapter because:

1. **Direct Telephony Protocol Alignment**: OpenAI explicitly documents native SIP trunk integration (`realtime-sip`) and native G.711u/a codecs at 8 kHz, whereas Gemini Live requires PCM16 (16/24 kHz), necessitating real-time up/down-sampling bridges in telephony worker pipelines.
2. **Deterministic Wire-Level Truncation**: OpenAI Realtime specifies explicit client/server events for `conversation.item.truncate` with exact millisecond offsets (`audio_end_ms`) and `response.cancel`, directly satisfying SD §9 and §11 requirements for local audio timing fences upon caller barge-in.
3. **Strict Function Calling Schema**: Realtime tool definitions map 1:1 to `@drts/contracts` JSON schemas without needing external third-party agent orchestration frameworks (such as LiveKit or Pipecat).

### 1.3 Official Documentation References

- **OpenAI Realtime API Guide**: [https://developers.openai.com/api/docs/guides/realtime](https://developers.openai.com/api/docs/guides/realtime)
- **OpenAI Realtime SIP Telephony Guide**: [https://developers.openai.com/api/docs/guides/realtime-sip](https://developers.openai.com/api/docs/guides/realtime-sip)
- **OpenAI Realtime Pricing & Usage Guide**: [https://developers.openai.com/api/docs/guides/realtime-costs](https://developers.openai.com/api/docs/guides/realtime-costs)

### 1.4 Hermetic Fixture Discipline & Production Guard

Neither OpenAI API keys nor commercial carrier SIP trunks are provisioned in this development environment. In accordance with SD acceptance rules:

- The adapter is implemented as an unforgeable hermetic fixture adapter (`OpenAiRealtimeFixtureAdapter`) with `isProductionCapable = false` and `mode = "fixture"`.
- Invoking `connect()` with `production: true` or unverified production credentials immediately throws `VoiceMediaProviderError("voice_fixture_forbidden")`, preventing unauthorized execution or simulated production capabilities.
- Live billing accounts and carrier network credentials remain strictly gated at `UV-EXEC-027` (vendor audit) and `UV-EXEC-028` (live PSTN validation).

### 1.5 Explicit Retention of Unknowns

The following parameters are formally classified as `unknown_pending_live`:

- **Taiwanese Hokkien (`nan-TW`) and Hakka (`hak-TW`) Dialect Quality**: While OpenAI documents Mandarin (`zh-TW`), native Taiwanese regional dialects are not officially benchmarked or guaranteed by the provider.
- **Carrier PSTN Network Telephony Characteristics**: Jitter buffer dynamics, packet loss under carrier network load, and re-INVITE timing remain unknown without live PSTN trunks.
- **Exact Production Telephony Billing**: Actual provider metering reconciliation vs. theoretical token formulas.

---

## 2. Shared Gate Adapter Architecture (`shared_gate_adapter_evidence`)

A central requirement of `UV-EXEC-026` is that the candidate model **does not invent a separate order truth or bypass business gates**:

```
+-----------------------------------------------------------------------------------------+
|                               CALLER TELEPHONY AUDIO (G.711u)                          |
+-----------------------------------------------------------------------------------------+
                                             |
                                             v
+-----------------------------------------------------------------------------------------+
|                  OpenAiRealtimeFixtureAdapter (Native Voice Adapter)                    |
|  - Bidirectional WebSocket Wire Protocol (/v1/realtime)                                 |
|  - Server VAD & Audio Framing (G.711u / 8 kHz)                                          |
|  - Emits: response.audio.delta, response.function_call_arguments.done                    |
+-----------------------------------------------------------------------------------------+
                                             |
                   +-------------------------+-------------------------+
                   | (Tool Proposal Event)                             | (Barge-in / Speech Start)
                   v                                                   v
+------------------------------------+               +------------------------------------+
|     RealtimeSharedGateBridge       |               |      RealtimeSharedGateBridge      |
|  - parseRealtimeFunctionCall()     |               |  - handleBargeIn(audioEndMs)       |
|  - validateNoBypassedMutations()   |               +------------------------------------+
+------------------------------------+                                 |
                   |                                                   v
                   v                                 +------------------------------------+
+------------------------------------+               |     VoiceMediaOutputFence          |
|    Shared DRTS Tool Gateway        |               |  - localClear() synchronously      |
|  - resolve_location                |               |  - generation incremented          |
|  - check_booking_eligibility       |               +------------------------------------+
|  - prepare_booking_readback        |                                 |
|  - request_handoff                 |                                 v
+------------------------------------+               +------------------------------------+
                   |                                 |   VoiceConfirmationController      |
                   v                                 |  - interrupt("unknown_input")      |
+------------------------------------+               |  - active readback plan aborted    |
|   VoiceConfirmationService (Gate)  |               +------------------------------------+
|  - Deterministic Readback Proof    |                                 |
|  - Signs confirmation_token        |                                 v
|  - Single DB Order Truth           |               +------------------------------------+
+------------------------------------+               | conversation.item.truncate (Wire)  |
                                                     +------------------------------------+
```

### 2.1 Shared Tool Gateway Integration

All function calling events from the Realtime model are parsed by `parseRealtimeFunctionCall()` and validated against the Zod schema `voiceToolProposalSchema` from `@drts/contracts`:

- Validated tools: `resolve_location`, `check_booking_eligibility`, `prepare_booking_readback`, `get_bound_booking_status`, `request_handoff`.
- Mutation protection: Any model proposal attempting to invoke `create_booking_receipt` directly is rejected by `validateNoBypassedMutations()`. Direct database mutations cannot be triggered from dialogue output.

### 2.2 Cancellation, Truncation & Output Timing Fence

When the caller interrupts assistant speech:

1. Server VAD emits `input_audio_buffer.speech_started`.
2. `RealtimeSharedGateBridge.handleBargeIn(audioEndMs)` is triggered:
   - Invokes `VoiceMediaOutputFence.localClear()` synchronously: CTI audio sink is flushed, playback status is set to `cleared`, and playback generation is incremented.
   - Invokes `VoiceConfirmationController.interrupt("unknown_input")`: active readback plan is aborted, preventing stale completion marks.
3. The adapter sends a client wire event `conversation.item.truncate` specifying the exact playback offset (`audio_end_ms: 1150`).
4. Any uncommitted confirmation state is invalidated; caller proof cannot be accepted for truncated readbacks.

### 2.3 Single Source of Truth for Bookings

Orders are created strictly through `VoiceConfirmationService` with an unexpired `confirmation_token` and verified snapshot hash after full deterministic readback. The native voice adapter cannot mint booking receipts independently.

---

## 3. Candidate Fixture Comparison Results (`candidate_fixture_comparison`)

The fair comparison was executed using the identical 120-scenario exploration benchmark (`tests/fixtures/unattended-voice/scenarios.json`) and rate card ledger (`tests/fixtures/unattended-voice/rate-cards.json`) across the baseline and candidate architectures:

### 3.1 Head-to-Head Benchmark Metrics (Load Multiplier: 1.0x)

| Metric                             | Modular Pipeline Baseline (`twm_llm_twm`) | Native Voice Candidate (`openai_realtime`) | Difference / Architectural Trade-off                    |
| :--------------------------------- | :---------------------------------------: | :----------------------------------------: | :------------------------------------------------------ |
| **Unattended Completion Rate**     |             90.83% (109/120)              |              90.83% (109/120)              | Parity (identical conversation policy & edge handling). |
| **Booking Success Rate**           |             89.17% (107/120)              |              89.17% (107/120)              | Parity on ground-truth serviceability.                  |
| **Handoff Rate**                   |              9.17% (11/120)               |               9.17% (11/120)               | Parity on ambiguity / safety handoff thresholds.        |
| **Error Booking Rate**             |                 **0.00%**                 |                 **0.00%**                  | Strict confirmation gate prevents unverified orders.    |
| **In-Flight Correction Retention** |                **100.00%**                |                **100.00%**                 | Truncation & draft invalidation fully effective.        |
| **Avg Clarifications / Call**      |                   0.88                    |                    0.88                    | Identical multi-turn clarification policy.              |
| **First Audio Latency (p50)**      |                 1,200 ms                  |                 **850 ms**                 | **-350 ms (-29.2%)** faster time-to-first-sound.        |
| **First Audio Latency (p95)**      |                 1,224 ms                  |                 **874 ms**                 | **-350 ms (-28.6%)** faster worst-case onset.           |
| **Turn Response Wait (p50)**       |                 1,450 ms                  |                 **980 ms**                 | **-470 ms (-32.4%)** faster conversational turn.        |
| **Turn Response Wait (p95)**       |                 1,474 ms                  |                **1,004 ms**                | **-470 ms (-31.9%)** conversational fluidity advantage. |
| **Tool Wait Latency (p95)**        |                  674 ms                   |                   674 ms                   | Parity (shared DRTS tool gateway).                      |
| **Barge-In Cutoff Latency (p95)**  |                  124 ms                   |                   124 ms                   | Parity (local CTI OutputFence clear < 300 ms SLA).      |

### 3.2 Full Cost Ledger Breakdown (NTD per Call, Avg 2.5 min duration)

| Cost Component (NTD)          | Baseline (`twm_llm_twm`) | Native Candidate (`openai_realtime`) | Cost Analysis & Unit Economics                                           |
| :---------------------------- | :----------------------: | :----------------------------------: | :----------------------------------------------------------------------- |
| **Telephony Leg Cost**        |        NT$ 1.500         |              NT$ 1.500               | Inbound carrier rate (NT$ 0.60/min × 2.5 min).                           |
| **Speech Layer Cost**         |        NT$ 1.850         |              NT$ 11.652              | TWM ASR (NT$ 0.74/min) vs Realtime Audio Tokens ($100/M in, $200/M out). |
| **LLM Reasoning Cost**        |        NT$ 0.158         |          Included in Audio           | Text LLM (Claude 3.7 Sonnet) vs Native multi-modal token stream.         |
| **Storage & Checkpoint**      |        NT$ 0.150         |              NT$ 0.150               | Dual-channel audio recording & immutable checkpoints.                    |
| **Amortized Human Labor**     |        NT$ 0.638         |              NT$ 0.638               | 9.17% handoff rate × 2 min × NT$ 3.48/min labor cost.                    |
| **Total Cost Per Call**       |      **NT$ 4.297**       |            **NT$ 13.942**            | **Native Realtime is 3.24x more expensive** than modular pipeline.       |
| **Cost / Successful Booking** |      **NT$ 4.819**       |            **NT$ 15.635**            | Financial trade-off: 470ms latency saving costs +NT$ 10.816 per booking. |

### 3.3 Per-Language Breakdown

| Language Code                | Total Scenarios | Completed Rate | Booked Rate | Avg Clarifications | Live Validation Status                  |
| :--------------------------- | :-------------: | :------------: | :---------: | :----------------: | :-------------------------------------- |
| `zh-TW` (Mandarin)           |       48        |     91.7%      |    89.6%    |        0.85        | Documented native support.              |
| `nan-TW` (Taiwanese Hokkien) |       36        |     88.9%      |    88.9%    |        0.92        | **Unknown pending live (UV-EXEC-028)**. |
| `hak-TW` (Taiwanese Hakka)   |       24        |     91.7%      |    87.5%    |        0.92        | **Unknown pending live (UV-EXEC-028)**. |
| `en-mixed` (Code-switching)  |       12        |     91.7%      |    91.7%    |        0.83        | Documented multi-lingual support.       |

> [!IMPORTANT]
> **Notice on Fixture Mode vs. Production Telephony Quality**:
> This fixture evaluation validates harness logic, conversation policies, tool boundaries, state consistency, and cost ledgers under hermetic test conditions. It does **NOT** claim production carrier PSTN voice quality or production carrier SLA. Real-world audio quality and Taiwanese dialect recognition require live PSTN trunk testing under `UV-EXEC-028`.

---

## 4. Verification & Acceptance Traceability

| Verification Step              | Command                                                                 |        Result        | Evidence                                                                                                                                               |
| :----------------------------- | :---------------------------------------------------------------------- | :------------------: | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Unit Test Suite**         | `pnpm exec vitest run tests/unit/uv-exec-026.test.ts`                   |   **PASS (11/11)**   | Verified candidate profile, wire protocol trace, barge-in truncation, tool schemas, mutation containment, in-flight correction, and unknown retention. |
| **2. TypeScript Strict Check** | `pnpm --filter @drts/voice-media-worker typecheck`                      | **PASS (0 errors)**  | Zero compilation or typing errors across media worker and native voice provider.                                                                       |
| **3. Evaluation Harness**      | `node operations/verification/unattended-voice-eval.mjs --mode fixture` |  **PASS (code 0)**   | Evaluates all candidates across 120 exploration scenarios with latency and cost ledgers.                                                               |
| **4. Coverage & Traceability** | `python3 operations/verification/check-unattended-voice-coverage.py`    | **PASS (48/48 ACs)** | All 32 FRs and 48 ACs traceable; no monolithic dumping into 025.                                                                                       |

---

## 5. Required Acceptance Evidence Summary

- `single_candidate_selection_record`: Documented selection of OpenAI Realtime (`gpt-4o-realtime-preview-2024-12-17`, API `v1`, G.711u 8 kHz telephony codec), official documentation citations, justification over Gemini Live, fixture discipline (`isProductionCapable = false`, `mode = 'fixture'`), and formal retention of unknowns for Taiwanese dialects and live costs.
- `shared_gate_adapter_evidence`: Verification that Realtime function calling events are strictly mapped to `@drts/contracts` tool schemas, direct database writes are blocked, caller barge-in triggers `conversation.item.truncate` and synchronously clears `VoiceMediaOutputFence` and invalidates `VoiceConfirmationController`, and order truth is minted solely via `VoiceConfirmationService`.
- `candidate_fixture_comparison`: Side-by-side evaluation across 120 exploration scenarios comparing `twm_llm_twm` and `openai_realtime`: native voice achieves 850ms p50 first audio and 980ms turn response latency (-32.4% vs modular baseline), with an economic trade-off of NT$ 13.942 vs NT$ 4.297 per call (3.24x cost ratio).
- `reviewed_candidate_sha`: Handoff to reviewer `Codex2` for candidate SHA verification prior to PR and CI merge.

### Signed hosted PSTN comparison

**Task UV-NATIVE-004**

The same evaluator validates admission and signed measurements for an isolated
hosted PSTN run. The admission phase requires the approved GitHub-hosted job,
its exact run and attempt, and a clean checkout at the approved full candidate
SHA. It emits the approved profiles, canonical holdout IDs, and the required
barge-in, reconnection, and handoff drills. The authorized hosted executor
produces the measurements. This CLI performs no provider or telephone calls.

Use the shared holdout, the approved load multiplier, and a fresh output path for either phase.

```sh
node operations/verification/unattended-voice-eval.mjs \
  --mode live --dataset holdout --load-multiplier "$approved_load" \
  --expected-sha "$candidate_sha" \
  --authorization-ref "$authorization_ref" \
  --hosted-authorization "$signed_approval" --output "$new_admission_path"
```

For evidence review, use the same candidate and approval with
`--hosted-evidence "$signed_measurements"` and a new output path. The review
phase verifies a previously completed run's signed envelope; it does not score
it (see below). Its measurements must fall within the signed approval window.

- The control plane supplies `UNATTENDED_VOICE_LIVE_AUTHORITY_PUBLIC_KEY`.
  The signed approval pins the repository and workflow SHA, run ID and attempt,
  candidate SHA, `isolated-pstn` environment, approval window, and the SHA-256
  digests for carrier, provider, billing, and privacy approvals.
- The hosted collector uses a distinct key with the verifier's trusted public
  half in `UNATTENDED_VOICE_HOSTED_EVIDENCE_PUBLIC_KEY`. The collector signs
  the measurement payload and binds it to the SHA-256 of the exact approval
  payload. Both JSON envelopes use Base64URL `payload` and `signature` fields
  with an Ed25519 signature over the decoded payload bytes.
- The two payloads bind the same holdout and tool-policy digests and each
  profile's runtime digest. Each profile measures every holdout scenario
  exactly once, runs the same three drills, and reports reconciled provider and
  carrier billing ledger digests in the approved currency.
- Hosted authorization and measurements use schema version 2. The authority
  signs a `scenario_audio_sha256` map with one digest per canonical holdout ID.
  The collector measures each profile using the approved source audio and
  computes `input_audio_sha256` from the source bytes it plays, before any
  topology-specific encoding. The evaluator compares every reported digest
  against the signed map. The aggregate report retains a digest of the map in
  holdout order. The restricted admission plan contains the per-case map.
- The verified artifact records `measurement_sha256` and the list of approved
  profile IDs that passed full verification (see the scoring boundary below
  for why it stops there). The input schema rejects free-text payloads,
  transcripts, names, and telephone-number fields. Fixture reports remain
  tagged as modeled scenario expectations.
- **Source-ledger binding (UV-NATIVE-004 R2/R3):** each profile's `billing.provider`
  and `billing.carrier` are themselves independently signed Ed25519 envelopes
  (Base64URL `payload`/`signature`), never plain self-reported numbers inside
  the hosted executor's own signed measurement payload. `--mode live
--hosted-evidence` verifies each against its own trusted public key --
  `UNATTENDED_VOICE_PROVIDER_LEDGER_PUBLIC_KEY` and
  `UNATTENDED_VOICE_CARRIER_LEDGER_PUBLIC_KEY` -- and requires all four
  signers (approval authority, hosted executor, provider ledger, carrier
  ledger) to be pairwise distinct. The hosted executor is never a trusted
  party for billing amounts on either side. Without both ledger public keys
  configured, hosted evidence stays unscored and fails closed, even when the
  candidate SHA, environment, and every other signature already match.
  Each ledger payload also binds the exact approved `run`, `candidate_sha`,
  and `authorization_sha256`, the exact `candidate_id`/`runtime_profile_sha256`
  it is for, and a deterministic SHA-256 of that profile's own ordered
  `cases`/`drills` (`measurement_sha256`) -- `validateBilledUsage` compares
  every one of these against the report and approval being scored, so a
  signed ledger attestation issued for one run, candidate, profile, or
  measurement set can never be replayed against a different comparison or
  tampered case data.
- **Hosted execution binding (UV-NATIVE-004 R4):** `--mode live --hosted-evidence`
  previously trusted a measurement purely from its signatures, never
  confirming the verifying process itself was running inside the approved
  isolated GitHub-hosted job on the approved candidate's clean checkout.
  A fully offline, self-signed report -- internally consistent but produced
  with no real hosted job at all -- was verified and scored as `mode: "live"`
  with a real `actual_cost`. `assertHostedExecution` (environment variables,
  run binding, exact checkout SHA, clean tracked tree) now runs before either
  admitting or scoring, closing this regardless of how plausible the
  surrounding signatures are.
- **Tool catalog binding (UV-NATIVE-004 R4):** `policy_sha256` alone never
  constrained which wire-level tools a native speech-to-speech profile
  (`openai_realtime`, `gemini_live`) actually executed, because the pinned
  policy document's own tool list had drifted from
  `DRTS_REALTIME_TOOLS` (the real function-calling catalog those adapters
  expose). Both the signed approval's and the signed measurement's entries
  for those two profiles now carry an explicit `tool_catalog_sha256`,
  verified against an independently computed digest of the committed
  `tools_catalog.tools` in `models-profiles.json` -- which a dedicated unit
  test pins to `DRTS_REALTIME_TOOLS` itself so the two cannot silently drift
  apart again. `twm_llm_twm` (a modular ASR+LLM+TTS pipeline) and
  `openai_provider_direct_sip` (the isolated provider-direct SIP PoC) do not
  bind to this catalog and are unaffected.
- **Verification/scoring boundary (UV-NATIVE-004 R4, Supervisor provenance
  decision 2026-12-04T22:35Z):** even with `assertHostedExecution` and the
  tool catalog pin above, this CLI has no independent channel to the real
  carrier/provider source records a genuine hosted PSTN call would produce --
  only the hosted executor's own signed self-report of them, which a fully
  offline, self-signed report is structurally indistinguishable from.
  `--mode live --hosted-evidence` therefore still fully verifies every
  signature and cross-field binding described above, but never emits
  `mode: "live"` / `evidence_class: "live_pstn"` or any aggregate score
  (matching outcomes, timings, `actual_cost`) from this path. It instead
  returns `mode: "evidence_verification"`, `evidence_class:
"verified_hosted_envelope"`, `scoring_status: "pending_source_verification"`,
  and `verified_profile_ids`: the approved profiles whose signed measurement
  passed every check. A separate, genuinely authorized live task -- with its
  own independent source-record channel (for example a verified GitHub OIDC
  attestation of the executing job plus independently supplied, digest-
  verified provider/carrier source receipts) -- is responsible for ever
  reporting a live score from real evidence.

Live PSTN execution and production readiness still require their operational
approvals and acceptance evidence.

## Hosted 原生 WebSocket 接線

Hosted executor 可用 `createHostedNativeVoiceTransportFactory` 將兩個候選接到 Node 的 WebSocket。執行端須用已驗證的 hosted 授權核對目標與有效期，並提供撤銷 signal。每次連線都會重做目標核對。Bearer header 用於握手，模型與部署範圍由授權目標固定。OpenAI Realtime 使用指定模型的官方端點。Gemini 使用核准的 Vertex 專案、位置、API 版本及完整模型資源，第一個 setup 須吻合該資源。[Node WebSocket](https://github.com/nodejs/undici/blob/main/docs/docs/api/WebSocket.md) [OpenAI Realtime WebSocket](https://developers.openai.com/api/docs/guides/realtime-websocket) [Google Gen AI 的 Live 接線](https://github.com/googleapis/js-genai/blob/main/src/live.ts)

傳輸會在授權到期、撤銷、握手逾時、收到超過限制的訊息或送出佇列已滿時關閉。送往候選 adapter 的錯誤事件省略供應商回傳細節。Vertex setup 用 JSON Schema 欄位承接共用工具定義。離線測試用合成 socket 和帳密覆蓋這些路徑，正式 executor 仍須提供具名授權並完成 hosted 實測。

Gemini 的輸入轉錄可能和其他 server 訊息交錯。要進入正式交易與政策播報，仍須接入可和當前 PBX 輸入核對的轉錄來源。[Gemini Live 轉錄協定](https://aistudio.google.com/api-reference/live#BidiGenerateContentServerContent)

## 可重用的比較評測收集介面與離線執行證明

`apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts` 提供可由未來獲准 hosted executor 重用的收集介面：

- `validateHostedAdmissionPlanForCollector`：核對主 CLI 產出的 schema version 2 `hosted_pstn_admission` 計畫（`holdout_sha256`、`policy_sha256`、`input_manifest_sha256`、`scenario_ids`、`scenario_audio_sha256` 與 `required_drills`），並在執行前比對每題編碼前來源音訊的 SHA-256。
- `collectNativeVoiceComparison`：以注入的 `NativeAudioDuplexSession` factory（可接 `createHostedNativeVoiceTransportFactory` 與離線 fixture socket 或未來獲准 Node WebSocket）與注入的 `CollectorClock`，依相同 holdout 序列、相同編碼前來源音訊位元組及相同 `DRTS_REALTIME_TOOLS` 工具策略驅動各候選，從實際 adapter 事件量測 `first_audio_ms`、`barge_in_ms`、`reconnect_ms`、`outcome`、`checked_fields`、`correct_fields` 與三項 drill（`barge_in`、`reconnect`、`handoff`）。
- 離線收集結果一律標記為 `mode: "fixture"`、`evidence_class: "fixture"`、`metrics_source: "fixture_duplex_adapter_events"`、`live_score_eligible: false`，且將供應商帳務、電信帳務、實體 PSTN 通話品質與台語／客語辨識保留為 `unknown_pending_live`。即使以 hosted 金鑰簽章後送入 `unattended-voice-eval.mjs --mode live --hosted-evidence`，主 CLI 仍維持 `[FAIL_CLOSED]` 拒絕且不寫出 live score。
- `apps/voice-media-worker/src/providers/native-voice/comparison-collector.ts` 不再提供任何把 `CollectedProfileMeasurements`（無論底層是合成 socket 還是未來真正的 hosted session，型別上完全無法區分來源）投影、包裝成 hosted `profiles[]` 欄位的函式（原 `projectProfileMeasurementsForHostedExecutor`，`UV-NATIVE-004` R3 移除）。該函式先前兩輪（R1 行程環境檢查、R2 獨立台帳簽章）修補後仍被 Supervisor 判定為可被在本機重現的「matching hosted context」繞過，本質上是把 fixture 收集結果洗白成 live 證據的管道；由於它在正式架構裡從未被任何生產路徑呼叫（只有測試在用），直接移除比持續加固更安全。未來真正的 hosted executor 是完全獨立的程式，直接產出已簽章的量測結果，不經過這個離線收集器。
- 主 CLI（`unattended-voice-eval.mjs`）的 `validateBilledUsage` 仍是 billing 唯一的信任邊界：`billing.provider`／`billing.carrier` 是各自獨立簽章的 Ed25519 envelope，解碼後除了 `source`／`evidence_sha256`／`amount_micros`，payload 內也必須帶 `run`、`candidate_sha`、`authorization_sha256`、`candidate_id`、`runtime_profile_sha256` 與該 profile 排序後 `cases`＋`drills` 的 deterministic SHA-256（`measurement_sha256`），並與這次要計分的 report/approval 逐一核對完全相同（`UV-NATIVE-004` R3）——單一簽署者核發的台帳憑證無法被重放到不同的 run、candidate、profile 或遭竄改的量測資料上。
- `collectNativeVoiceComparison` 的 `checkBookingReceipt` 候選 hook 把「對話模型提出 `prepare_booking_readback`」與「後端真的核發訂單憑證」分開量測，呼應 `native-booking-output.ts` 的 `createNativeBookingReceiptRenderer` 僅在收到帶 `pending`／`succeeded`／`rejected` 狀態的 `PbxBookingReceipt` 後才播報。沒有實作此 hook，或其回傳不是 `"succeeded"`，該情境即使對話回合乾淨完成也絕不計為 `"booked"`（`UV-NATIVE-004` R1 修補）——避免把尚待確認或已遭拒絕的訂單誤報為成功。

### 剩餘 Hosted 邊界

- 須於核准的隔離 GitHub-hosted job（`isolated-pstn`）由授權 executor 提供真實憑證、兩把獨立 Ed25519 金鑰（control-plane approval 與 hosted evidence）及真實供應商／電信 SIP 連線。
- 實際供應商與電信帳單對帳資料（`provider_usage_ledger`、`carrier_usage_ledger`）、真實 PSTN 抖動／掉包品質，以及 `nan-TW`／`hak-TW` 實測品質仍須等授權外部執行。
- Gemini Live 同輪輸入轉錄對齊與正式 `UV-NATIVE-004` 前置依賴（`UV-NATIVE-003`、`UV-PBX-003`、`UV-RAG-004`）合併與獨立審查仍為正式驗收條件。

## UV-EVAL-RECEIPTS-20261211 — 四來源離線成本對帳

本節實作 [11/30 計畫 §3 Wave 4](../03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md) 的離線工程；正式依據為該節的 CDR、模型、GCP、人工四項成本要求。`--mode reconcile` 只讀本機去識別化檔案，不啟動產品、不接供應商、不撥號、不收集個資、不計費。合成測試即使簽章全部一致，也只會產生 `offline_source_receipt_reconciliation`。不產生 `live_pstn`、正式 `actual_cost`、真通話延遲或成功率；UV-EXEC-028／029 的真實收據、PSTN 與試點仍須另驗。

### 信任與來源交付

原正式 CLI 的 `validateHostedApproval`、`verifyHostedMeasurements`、`validateBilledUsage` 及 Ed25519 封套驗證繼續適用。離線模式只略過 `assertHostedExecution`，所以可以在沒有 GitHub hosted runner 的環境檢查合成內容；原 `--mode live` 的 hosted admission／verification 邊界不變。未提供任何獨立來源時，輸出仍為 `pending_source_verification`，不能把封套裡的兩份 ledger 當成原始來源。

獨立 verifier 的營運／財務稽核管理者（不是通話執行器）須先在其受控執行環境配置：

- 既有 approval、hosted evidence、carrier/provider ledger 公鑰環境變數。
- `UNATTENDED_VOICE_SOURCE_TRUST_ROOT_PUBLIC_KEY`：經外部稽核管理者核准的 Ed25519 root 公鑰；不是本次 executor 提供的 key。
- `UNATTENDED_VOICE_SOURCE_TRUST_REGISTRY`：由上述 root 簽署的 registry 檔案路徑。路徑只定位檔案，信任來自預先配置 root 的簽章。

管理者須經獨立來源交付流程，核對電信帳務匯出、模型帳務匯出、GCP billing export、客服處理系統匯出的來源控制者及公鑰，再簽 registry。四個來源 `identity` 與 key 必須各自不同，且與 root、approval、executor、兩個 ledger signer 全部不同；registry 另外 pin approval/executor 和兩個既有 ledger key 的 SPKI SHA-256。公鑰指紋由 `sha256(publicKey.export({type:'spki', format:'der'}))` 計算。各角色只能驗證自己那一類來源，不可互換。

Registry 同時核准每個 profile 的 `batch_id`、去識別化 call ID、scenario ID 及批准的 audio digest，並 pin run、candidate SHA、authorization payload digest、runtime profile 與 measurement digest。這份核准應由管理者從獨立執行授權／call correlation 核對後簽發，不能直接照抄 executor 聲稱的 call 清單。來源管理者從原始系統匯出去識別化逐通紀錄，使用獨立來源 key 簽名，經 verifier 管理者控制的唯讀通道交付；執行器不能持有 root／來源／ledger 私鑰或修改 verifier 的 trust environment。

密碼學驗證只能核對已配置的信任錨；若操作者能任意替換 root、registry 與所有環境 key，就只能證明其自建 fixture 內部一致，不能證明真實供應商或組織獨立性。本票的測試刻意使用合成 key，並一律保留離線證據分類。CLI 不接受 receipt 內嵌公鑰、CLI 自選來源公鑰或 executor 封套內副本來建立信任。

### CLI 與脫敏資料形狀

```bash
node operations/verification/unattended-voice-eval.mjs \
  --mode reconcile --dataset holdout --load-multiplier 1 \
  --authorization-ref AUTH-UV-LIVE-OFFLINE-RECEIPT-TEST \
  --expected-sha <full-40-hex-candidate-sha> \
  --hosted-authorization approval.json --hosted-evidence report.json \
  --carrier-records cdr.json --provider-records model.json \
  --gcp-records cloud.json --human-records handling.json \
  --output new-offline-result.json
```

所有 signed envelope 沿用 `{payload, signature}`：payload 為原始 UTF-8 JSON bytes 的 canonical base64url 編碼，signature 為對同一 bytes 的 Ed25519 簽章（base64url，非對重新序列化後的物件簽章）。來源 `evidence_sha256` 是 **payload 原始 bytes** 的 SHA-256；不是檔案路徑、整個封套或 executor 內的副本。每個 bundle 為 `{schema_version:1, receipts:[signedEnvelopePerProfile]}`；一個選定 profile 對應一份 signed payload，不可重複或漏 profile。每個檔案最多 2 MiB，只接受一般檔案。輸出採新檔案模式，不覆寫舊證據。

以下是 payload **形狀**（placeholder 需由獨立系統填入，實際可執行的完整合成產生器見契約測試的 `fixtures`，不使用真號碼、帳號、transcript 或人員姓名）：

```js
// 共用 binding；measurements 的順序和既有 evaluator 完全相同。
const binding = {
  run: {
    repository: "ajoe734/drts-fleet-platform",
    workflow_sha: "<40hex>",
    run_id: "321",
    run_attempt: 1,
  },
  candidate_sha: "<40hex>",
  authorization_sha256: "<sha256 approval payload>",
  candidate_id: "openai_realtime",
  runtime_profile_sha256: "<64hex>",
  measurement_sha256:
    "<sha256 JSON.stringify({tool_catalog_sha256, cases, drills})>",
};

// root-signed registry payload
const registry = {
  schema_version: 1,
  evidence_class: "offline_source_trust_registry",
  candidate_sha: binding.candidate_sha,
  authorization_sha256: binding.authorization_sha256,
  run: binding.run,
  authority_key_sha256: "<SPKI sha256>",
  executor_key_sha256: "<SPKI sha256>",
  sources: {
    carrier: {
      identity: "carrier-audit",
      source: "carrier_usage_ledger",
      public_key: "<PEM>",
      ledger_key_sha256: "<carrier ledger SPKI sha256>",
    },
    provider: {
      identity: "model-audit",
      source: "provider_usage_ledger",
      public_key: "<PEM>",
      ledger_key_sha256: "<provider ledger SPKI sha256>",
    },
    gcp: {
      identity: "cloud-audit",
      source: "gcp_billing_export",
      public_key: "<PEM>",
      ledger_key_sha256: null,
    },
    human: {
      identity: "staffing-audit",
      source: "human_handling_records",
      public_key: "<PEM>",
      ledger_key_sha256: null,
    },
  },
  batches: [
    {
      ...binding,
      batch_id: "batch-0",
      calls: [
        {
          call_id: "call-0-0",
          scenario_id: "UV-HOLD-001",
          input_audio_sha256: "<approved audio sha256>",
        },
        // one distinct call for every approved holdout scenario; no reused ID across profiles
      ],
    },
  ],
};

// independent carrier payload (provider changes source, identity and amounts)
const cdr = {
  schema_version: 1,
  ...binding,
  source: "carrier_usage_ledger",
  identity: "carrier-audit",
  batch_id: "batch-0",
  currency: "TWD",
  period: {
    start: "2026-12-11T00:00:00.000Z",
    end: "2026-12-12T00:00:00.000Z",
  },
  allocation: null,
  rows: [{ record_id: "cdr-0", call_id: "call-0-0", amount_micros: 100 }],
};
// human payload uses the same binding, batch, currency and period:
const humanRow = {
  record_id: "handling-0",
  call_id: "call-0-0",
  handled: true,
  handling_seconds: 60,
  amount_micros: 2000,
};
const noHumanRow = {
  record_id: "handling-1",
  call_id: "call-0-1",
  handled: false,
  handling_seconds: 0,
  amount_micros: 0,
};
// cloud payload uses source=gcp_billing_export; rows are independently billed
// totals covering the whole declared scope, including shared infrastructure.
const cloudRow = { record_id: "cloud-export-0", amount_micros: 1000 };
const cloudAllocation = {
  method: "equal_per_call",
  scope_id: "pbx-media-storage-scope",
  candidate_sha: binding.candidate_sha,
  candidate_id: binding.candidate_id,
  denominator_call_ids: ["call-0-0", "other-scope-call"],
  allocated_call_ids: ["call-0-0"],
};
```

實際檔案必須完整列出所有核准 calls／profiles；上述單列縮寫不是可直接通過的 fixture。逐通電信／模型金額須先由來源帳務系統依 call correlation 匯總，每側每通恰一列；不接受重複 call 計價或缺單。兩側 source digest 和總額必須分別等於既有 signed ledger 的 `evidence_sha256`／`amount_micros`。所有 binding、source、identity、currency 逐項核對，不接受跨 run／candidate／profile／measurement／batch。

### 採計期間、分攤與輸出界線

每項來源明列 ISO UTC 採計期間，須涵蓋 report 的起迄時間。成本分母為 registry 核准的該候選完整 call cohort，不使用空集合，也不把不同候選混成同一分母。成本屬於這批通話；額外 operational drills 若有付費通話，須另有完整授權／來源批次，不能把其成本靜默移入或移出本 cohort。GCP 來源管理者須確認 scope 完整包含 PBX/media、control plane、錄音儲存等適用帳單費用，並記錄其共享 scope ID。來源簽署的 `denominator_call_ids` 為該期間共享範圍的所有通話（含其他未評測 cohort），`allocated_call_ids` 必須恰好等於該候選的核准通話；不能包含另一受評 profile 的 call。只支援均分：`sum(billed rows) * allocated calls / denominator calls`。不支援的分攤、缺少分母或無法整數分攤的 micros 都標 `unallocatable`，不推估或四捨五入成零。

人工來源只支援直接逐通歸屬：每通均須有處理系統匯出的 handled 狀態、實際秒數和帳列 micros（含有憑據的無接手紀錄）。接手須有正秒數與成本；report 是 `handoff_human` 時不得用無接手／零紀錄通過。只有來源證實該通未處理，且秒數與金額均零，才接受零；不能以空 rows、漏檔、缺值、預估人工分鐘費率代替。若營運只有共用人力總額，須先由獨立人力帳務方完成逐通可稽核歸屬，否則缺項／partial。

- 電信與模型必須成對提供；只給一側、漏任何 profile/call、重複 record ID／call ID、金額非非負安全整數 micros、總和溢位都拒絕。四來源總和亦檢查溢位。
- 僅兩項可輸出 `reconciled_usage_subtotal_micros`，但 `cost_status: partial`、GCP／human `missing`、完整成本欄位為 null。少任一項或 GCP 無法分攤皆不得表示完整每通成本。
- 四項齊全且可分攤才有 `cost_status: complete`、`offline_full_cost_micros` 與 `offline_full_cost_per_call: {numerator_micros, denominator_calls}`。使用精確分數避免每通微元除不盡時偷偷取整。
- 各來源輸出保留 source、identity、原始摘要、batch、採計期間、allocation 與 call denominator。輸出不包含原始 rows 或通話結果／延遲聚合。

### 驗收與重跑（沿用本 task 記錄）

```bash
timeout 180s pnpm exec vitest run tests/contract/unattended-voice-source-receipts.test.ts tests/unit/voice-native-sip-gcp/uv-native-004.test.ts
git diff --check
```

契約測試會產生獨立合成簽章、完整 holdout 與兩個候選，直接 spawn 正式 evaluator CLI；不 mock 掉對帳或封套／ledger 驗證。測試結束刪除小型 `/tmp/uv-source-receipts-*` fixture；持久紀錄在 canonical root `.local/uv-eval-receipts-20261211-*.log`。未啟動任何 runtime／browser／DB。

| Finding／驗收項                                           | 原始碼依據與修改位置                                                                                    | 舊版重現 → 修正版結果                                                                                      | 命令、版本與證據                                                     | 未驗項與限制                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `receipt_reconciliation_cli_regression`：缺獨立原始四來源 | `unattended-voice-eval.mjs`: `runHostedEvaluation`／`runEvaluation`；新 `reconcileSourceReceipts`       | 基線 `2ae74ce39` 無 reconcile CLI；本候選以正式 CLI 測完整四項、零人工、兩項小計、無法分攤、竄改與信任負例 | 上述 timeout 命令；結果見下方交付紀錄與 `.local` logs                | 全為合成離線驗收；真實 CDR／帳單與組織控制權由 UV-EXEC-028／029 提供 |
| UV-NATIVE-004 原 hosted 邊界回歸                          | 原 `validateHostedApproval`、`verifyHostedMeasurements`、`validateBilledUsage`、`assertHostedExecution` | 原測試同跑，既有 live 路徑仍不能從自簽 fixture 取得 live 分數                                              | 同上 `tests/unit/voice-native-sip-gcp/uv-native-004.test.ts`         | 未宣稱真 PSTN、效能或真實成功率                                      |
| `same_sha_review_ci_and_dev_merge`                        | 原 candidate lifecycle；reviewer `Claude2`                                                              | pending：以最終 handoff SHA 核對獨立 review、CI、dev merge                                                 | PR head／candidate SHA 由 handoff 和 GitHub bus 記錄，merge SHA 另記 | 本機測試不是 CI／review／merge 通過證據                              |
