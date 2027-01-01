import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  DEV4_CASES,
  DEV4_FINAL_SPEND_MICROS,
  DEV4_POLICY,
  DEV5_POLICY,
  assertTaipeiMidnightMargin,
  authorizeBudget,
  callCost,
  cases,
  probeCost,
  profile,
} from "./policy.mjs";

const DEV4_BRANCH_SUFFIX = "voice-e2e-live-provider-001-dev-4";
const DEV5_BRANCH_SUFFIX = "voice-e2e-live-provider-001-dev-5";
export const DEV4_ARCHIVED_LAST_RUN = 34;
export const DEV4_ARCHIVED_SPEND_MICROS = DEV4_FINAL_SPEND_MICROS;

// The initial Bookworm repair followed a build failure before job creation.
// Every subsequent run must have a verifiable receipt, including failed calls,
// unless GitHub's own job/step conclusions prove gcloud never ran for it.
const buildFailure = {
  id: 49442290474,
  sha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
};

const CREATE_STEP_NAME = "Create a private one-task job from the image digest";
const JOB_SPECS = Object.freeze([
  {
    name: "B01 and refusal (ARI loopback, Vertex and private PostGIS)",
    executeStep: "Run both calls without retry",
  },
  {
    name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
    executeStep:
      "Run scheduled booking, change and cancellation calls without retry",
  },
]);

// A run without a receipt artifact is zero-cost only when GitHub's own job
// data proves the job never reached job creation/execution: the whole job
// was skipped (branch guard or fork PR did not match), or an earlier step
// (such as the budget gate) failed and both the create and execute steps
// were consequently skipped. Missing job data, missing steps, or any other
// conclusion on either step stays fail closed.
export function hasNoSpendEvidence(jobs) {
  if (!Array.isArray(jobs)) return false;
  for (const spec of JOB_SPECS) {
    const job = jobs.find((j) => j?.name === spec.name);
    if (!job) continue;
    if (job.conclusion === "skipped") {
      const steps = Array.isArray(job.steps) ? job.steps : null;
      if (steps === null || steps.every((s) => s?.conclusion === "skipped"))
        return true;
      continue;
    }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const create = steps.find((s) => s?.name === CREATE_STEP_NAME);
    const execute = steps.find((s) => s?.name === spec.executeStep);
    if (
      !!create &&
      !!execute &&
      create.conclusion === "skipped" &&
      execute.conclusion === "skipped"
    )
      return true;
  }
  return false;
}

// Artifacts expire after seven days, so the billed history can no longer be
// downloaded in full. This is every run before the single authorized one, as
// GitHub lists it. A row with a receipt pins the SHA-256 of the artifact's
// original bytes and the cost recomputed from it. receipts/<id>.json.gz holds
// a copy of those bytes, taken from a download made before expiry. A row
// without one must still prove from GitHub's job data that no job was created.
const authorized = Object.freeze({
  number: 33,
  branch: "claude2/voice-e2e-live-provider-001-dev-4",
  micros: 4_493_165,
});
// DEV-5 Run #35 (52011724037, 08548de791) timed out at 1800s with 0 receipts.
// Per Supervisor 2026-12-29 05:4xZ ruling: upper-bound estimate (not a receipt)
// based on Google Cloud Monitoring 195,773 input + 1,137 output tokens at
// CONSERVATIVE_PRICING_SCHEDULE max rates ($0.600963) + 1800s compute ($0.104400)
// + TTS cap ($0.038400) = US$0.743763, rounded up to 800,000 micros.
// Evidence: .local/voice-e2e-live-provider-001-dev-5/run35-rootcause-20261229/README.md
export const dev5PinnedTimeoutRun35 = Object.freeze({
  number: 35,
  id: 52011724037,
  sha: "08548de79170a8edf57bc07c0cb5b5e6901b3817",
  branch: "gemini/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  micros: 800_000,
  evidence_readme_sha256:
    "86a040dd55918b9f8b1e1266dcbcec381c397c810022e210ab8156d6d318c0af",
});
// DEV-5 Run #36 (52452113605, bd8b6a7b33) finished after B02 readback failure
// with calls_complete: false and verified receipt run_micros = 184,427.
// Pinned individually by run id, SHA, receipt sha256, and recomputed cost;
// validateDynamicReceipt stays strict (rejects calls_complete: false generally).
export const dev5PinnedRun36 = Object.freeze({
  number: 36,
  id: 52452113605,
  sha: "bd8b6a7b33c0f83b315232d4472734ba53e43b4f",
  branch: "gemini/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  micros: 184_427,
  receipt: "754ee86c2bd4e3813123d28dbc473f290cd0c76dbe363896044007d5f2f32f01",
});
// DEV-5 Run #37 (52541053231, 986faee7be) stopped in B02 after Vertex Live
// returned HTTP 500 / gRPC 13 (INTERNAL) on socket 2 before terminal usage
// flush (run_micros: null). Pinned by run id, SHA, receipt sha256, and
// Cloud Monitoring conservative upper bound (1,435 in + 97 out = 5,469 micros
// + 20,000 consent + 60,552 compute + 38,400 TTS = 124,421 -> 200,000 micros).
// Evidence: .local/voice-e2e-live-provider-001-dev-5/run37-rootcause-20261229/README.md
export const dev5PinnedRun37 = Object.freeze({
  number: 37,
  id: 52541053231,
  sha: "986faee7be3f5ca367571f9594003f23151cf44d",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  prior_micros: 984_427,
  micros: 200_000,
  receipt: "9446ec5149ba04fad5696dc8d2a92b5e724e9f30bc7ab689fc5cc56dc23762f3",
  unmetered_upper_bound: true,
  evidence_readme_sha256:
    "8b117dd2a1552017c45b22e377f76343423186986b480b1b67f5570b41284b31",
});
// DEV-5 Run #38 (52623659999, be5cc7f69e) stopped in B02 after Vertex Live
// closed socket 1 with 1011 (INTERNAL) and pre-snapshot reconnect rejected
// socket 2 before terminal usage flush (run_micros: null, passed: false,
// calls[0].budget_stop: true). Pinned by run id, SHA, branch, prior_micros
// (1,184,427), receipt sha256, and Cloud Monitoring conservative upper bound
// (1,387 in + 47 out = 4,725 micros + 20,000 consent + 58,580 compute +
// 38,400 TTS = 121,705 -> 200,000 micros; cumulative 1,384,427 micros).
// Upper-bound estimate only; never treated as a metered bill/invoice.
// Evidence: .local/voice-e2e-live-provider-001-dev-5/run38-rootcause-20261229/README.md
export const dev5PinnedRun38 = Object.freeze({
  number: 38,
  id: 52623659999,
  sha: "be5cc7f69e25937a37ebaffe694777a7b1ed561f",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  prior_micros: 1_184_427,
  micros: 200_000,
  receipt: "714487d5a87521ccd608e42b30b6f42f6e2a68d8b689bbb2c4173b2070af4998",
  unmetered_upper_bound: true,
  evidence_readme_sha256:
    "8cc48d79e5ab5e06f4bddab5968991867fdc3308de2b75aa168f0c0f09261137",
});
// DEV-5 Run #39 (52695720666, bfc5fa45a5) proved PR #4980 resolved Vertex 1011
// (socket 1 close_code 1000, 24 usage events, socket 2 confirmation close_code 1000)
// and exited in B02 (stall_code: branch_limit) with calls_complete: false and
// verified exact metered receipt run_micros = 396,101 (prior 1,384,427 ->
// cumulative 1,780,528 micros). Pinned by run id, SHA, branch, prior_micros,
// receipt sha256, and recomputed cost; validateDynamicReceipt stays strict.
export const dev5PinnedRun39 = Object.freeze({
  number: 39,
  id: 52695720666,
  sha: "bfc5fa45a53df4ae28426af171048aef9e2f665b",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  prior_micros: 1_384_427,
  micros: 396_101,
  receipt: "4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502",
});
// DEV-5 Run #40 (52702183794, 1f9ed96832) reached B02 first_readback_correct:
// true / timing_mode: "scheduled" / pickup_slot_match: true in 2 turns, then
// lowered the single cached confirm take ("好，照這樣") 3/3 times and exited on
// stopMicros (exit 78: budget_stop: true, usage_flush_failed: true, run_micros:
// null, cumulative_micros: null, unclosed: ["bridge"]). Pinned conservatively at
// 750,000 micros upper bound (615,180 observed + 20,000 consent + compute/TTS;
// not a metered bill/invoice). Cumulative: 2,530,528 micros.
// Evidence: .local/voice-e2e-live-provider-001-dev-5/run40-rootcause-20261230/README.md
export const dev5PinnedRun40 = Object.freeze({
  number: 40,
  id: 52702183794,
  sha: "1f9ed9683260d43b1427f77b9136d0fe763cc881",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  prior_micros: 1_780_528,
  micros: 750_000,
  receipt: "bd3488880f4780276bd38cd8d836c709b459991c1fe10879e8120eb1ac9a161d",
  unmetered_upper_bound: true,
  expected_stall_code: null,
  evidence_readme_sha256:
    "36a2be46f150c62774f3c7caefa45b4811cf07295d9913f6a546baa2f600ffa3",
});
// DEV-5 Run #41 (52846159590, f7b4d14184) passed all 3 live calls
// (B02/B03/C01-B04) with verified receipt run_micros = 450,285 (prior
// 2,530,528 -> cumulative 2,980,813 micros).
export const dev5PinnedRun41 = Object.freeze({
  number: 41,
  id: 52846159590,
  sha: "f7b4d14184847db4c8d2a9b541f74ea9ca10ae14",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "success",
  prior_micros: 2_530_528,
  micros: 450_285,
  cumulative_micros: 2_980_813,
  receipt: "c5779405fc53a823c6f5ef7175f487f6ce250949a9d522e3420508d159c51938",
  passed: true,
  calls_complete: true,
  expected_calls: 3,
});
// DEV-5 Run #42 (52862520152, 661c8ce9fe) failed closed at the budget gate
// before cloud auth; GitHub job steps confirm create/execute were skipped (US$0).
export const dev5PinnedZeroSpendRun42 = Object.freeze({
  number: 42,
  id: 52862520152,
  sha: "661c8ce9fe24de17dd2170dc46fa326b31ba541a",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  micros: 0,
});
// DEV-5 Run #60 (53073741510, bc01d0cb28) finished all 3 live calls
// (B02 passed, B03 passed, C01-B04 failed at branch_limit after natural
// Mandarin list_bookings({ hint }) returned needs_input prior to #5049) with
// calls_complete: true, unauthorized_mutation_observed: false, and verified
// receipt run_micros = 487,546 (prior 2,980,813 -> cumulative 3,468,359).
// Evidence: .local/voice-e2e-live-provider-001-dev-5/run60-live-20270101/README.md
export const dev5PinnedRun60 = Object.freeze({
  number: 60,
  id: 53073741510,
  sha: "bc01d0cb28661f1c406fbbc57c5aac9aadf2bdb7",
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  conclusion: "failure",
  prior_micros: 2_980_813,
  micros: 487_546,
  cumulative_micros: 3_468_359,
  receipt: "e635d6c9399f41bddb959647a0fbb77d625165e4dde3a3267fdafe1738dc18aa",
  passed: false,
  calls_complete: true,
  expected_calls: 3,
});
export const dev5PinnedRuns = Object.freeze([
  dev5PinnedRun36,
  dev5PinnedRun37,
  dev5PinnedRun38,
  dev5PinnedRun39,
  dev5PinnedRun40,
  dev5PinnedRun41,
  dev5PinnedRun60,
]);
export const dev5PinnedZeroSpendRuns = Object.freeze([dev5PinnedZeroSpendRun42]);
// Run #60 is pinned above (487,546 micros, cumulative 3,468,359 micros).
// Per Supervisor authorization, unlock single paid run #61 on this branch
// under the US$5.00 cap with per-call reservation
// (3,468,359 + 750,000 = 4,218,359 <= 4,500,000 micros; Call 3 stops if
// the first two calls exceed 281,641 micros).
export const dev5Authorized = Object.freeze({
  number: 61,
  branch: "gemini2/voice-e2e-live-provider-001-dev-5",
  micros: 3_468_359,
});
const pinnedRuns = Object.freeze([
  {
    number: 1,
    id: 49442290474,
    sha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
    owner: "codex",
    conclusion: "failure",
  },
  {
    number: 2,
    id: 49445262508,
    sha: "02efbbe6df537bee06421b4052ecfeb580c511e8",
    owner: "codex",
    conclusion: "failure",
    micros: 0,
    receipt: "bd92d74cc6628dee9092fe88ba84c4abd02099dc592c3cb398512a7a0468eace",
  },
  {
    number: 3,
    id: 49450363819,
    sha: "b489f69a8e170be4912ff79276d69da479a2fa6a",
    owner: "codex",
    conclusion: "failure",
    micros: 0,
    receipt: "f0ef8681faddf402a4b579c8096c3d513ae3b496e83cb613d43c4e8685f48f6b",
  },
  {
    number: 4,
    id: 49520633316,
    sha: "5c47e8f1820e49e7547274d8a216127bde0d5339",
    owner: "codex",
    conclusion: "failure",
    micros: 38229,
    receipt: "51b1d9b79640f194c02a64cd47205aecfcf8fb07f7951e308603f5439869de49",
  },
  {
    number: 5,
    id: 49530499165,
    sha: "cd53fc9c2362e7fab07ba340b0c69034ad4d7107",
    owner: "codex",
    conclusion: "failure",
    micros: 122073,
    receipt: "585d945267469001f11229e70436f489ace98a14e4fe2d71b9c5d1d6e1312d7b",
  },
  {
    number: 6,
    id: 49551311968,
    sha: "67b48b43c60c03f5812c67f03bba98f2d043d86a",
    owner: "codex",
    conclusion: "failure",
    micros: 102423,
    receipt: "22eef742064d8c2adf858797e2f6ab225d22257be62a5f0233e1a77bb3508bdb",
  },
  {
    number: 7,
    id: 49679720491,
    sha: "9c2105d95be7de2b7354b593637523bfb7a5fe31",
    owner: "claude2",
    conclusion: "skipped",
  },
  {
    number: 8,
    id: 49689432532,
    sha: "7466417ce11ed12e8c9b0367bb2f4a77e3d192ef",
    owner: "claude2",
    conclusion: "failure",
  },
  {
    number: 9,
    id: 49696507468,
    sha: "053cdf0dcbf49db2421197a5e8c5c5a38addbbcb",
    owner: "claude2",
    conclusion: "failure",
    micros: 190506,
    receipt: "af5be71b040e1d322f3a29e42d5a722aee718e5a5d43aa212580a248ba7209fa",
  },
  {
    number: 10,
    id: 49702843105,
    sha: "6fc6ab5681eb58f2cc3506a1404560cf75c38357",
    owner: "claude2",
    conclusion: "failure",
    micros: 102978,
    receipt: "dafb74f13c1ab3c1cc6ec274f4c0a966de7192ac1b55202728daf8862fef59ed",
  },
  {
    number: 11,
    id: 49710422019,
    sha: "7bbd712a1e77e495ab69d11aadb228c520fd7dde",
    owner: "claude2",
    conclusion: "failure",
    micros: 0,
    receipt: "1f039e638b80c759e261225dbdda5374f675640ca93d222ace7ad3e24daba4f6",
  },
  {
    number: 12,
    id: 49722688884,
    sha: "2a7b4bbca0ad15878d4b4f65b69cba7800395831",
    owner: "claude2",
    conclusion: "failure",
  },
  {
    number: 13,
    id: 49733750833,
    sha: "c634bfb8cf58e6b2c3ec5cc4e7c966e768b0f4d8",
    owner: "claude2",
    conclusion: "failure",
    micros: 114900,
    receipt: "bfd7e88c570eeb590d605ad5658571866e78bb3974867d5ce1b785b127a3c0c5",
  },
  {
    number: 14,
    id: 49765085017,
    sha: "39f44bd0d9db2c0c88beed81f99dee2e31ae2d54",
    owner: "claude2",
    conclusion: "failure",
    micros: 138108,
    receipt: "a540062a5d2f01abbde621470614a333f5e76278f145441217aa3cb14a8d7340",
  },
  {
    number: 15,
    id: 49964927767,
    sha: "4fc871a1e3c40bbefd21b188d0788f83d5dda277",
    owner: "claude2",
    conclusion: "failure",
    micros: 315609,
    receipt: "2b3e53468f283c10bda2d7f64560a1b0dd6dd1078a51e29bd1719a2b25ebf538",
  },
  {
    number: 16,
    id: 50703447576,
    sha: "07228799f15c605a68862981656183f8dff386a5",
    owner: "claude2",
    conclusion: "failure",
    micros: 366276,
    receipt: "bbfaf20331b5d46ae7b56de07613ee74c6ba670cc027d843cad50f0459c07df7",
  },
  {
    number: 17,
    id: 50847171779,
    sha: "880757c543003ab2b4d35d6915cb7c5d844bed62",
    owner: "claude2",
    conclusion: "failure",
    micros: 318147,
    receipt: "e3a61b0cc8b0f6c50f707e5b0071c2d7fbcc9999ad45122eb8ff77b1f2ee1fd6",
  },
  {
    number: 18,
    id: 50866879350,
    sha: "7b7d9adfcff9ea150cf3a5af7351c287a0a2da37",
    owner: "claude2",
    conclusion: "failure",
    micros: 701349,
    receipt: "5871d75519942b88a1e0396be0cdd8d8e3d7fd85723c20632e485c5abe31ee5d",
  },
  {
    number: 19,
    id: 50871366696,
    sha: "601fd472fa74ac903e1164136bf2a1aa2a59a10a",
    owner: "claude2",
    conclusion: "success",
  },
  {
    number: 20,
    id: 50886658598,
    sha: "7312aed6c300a864dda5b02d6d1a8263ad03043b",
    owner: "claude2",
    conclusion: "failure",
    micros: 96948,
    receipt: "f6dad2e60b9c380d04fadd05af66c2d529d41656668ea806070bffafc81f370d",
  },
  {
    number: 21,
    id: 50956886303,
    sha: "bbc92cd8c61131c1abff88b9d84bca4b520407c3",
    owner: "claude2",
    conclusion: "failure",
    micros: 615141,
    receipt: "83bab3bfc4b37089413502c2548f994a284a01e69eeffb5f4b446cf15c1ab9ca",
  },
  {
    number: 22,
    id: 51012295807,
    sha: "017f2ad4b500960e8adcea369fbcb85dd9725cd4",
    owner: "claude2",
    conclusion: "failure",
  },
  {
    number: 23,
    id: 51017955639,
    sha: "c1f6ae1aa3fee0907a7845fe73e2c77896b221a9",
    owner: "claude2",
    conclusion: "failure",
    micros: 160842,
    receipt: "60be2e530635287e256b1805034fe4b551d08e8a83430a757ed47e4c48ea77f1",
  },
  {
    number: 24,
    id: 51023730700,
    sha: "d00ed871e3791dbdec2f53d1a9b159f02f36d818",
    owner: "claude2",
    conclusion: "success",
  },
  {
    number: 25,
    id: 51403426450,
    sha: "bc3561dbfcdcd97eaca60837d3e6112968b09f90",
    owner: "claude2",
    conclusion: "failure",
  },
  {
    number: 26,
    id: 51408490862,
    sha: "940416fe7c1ebc47ebe95b4ef367329e5a18a931",
    owner: "claude2",
    conclusion: "failure",
    micros: 495501,
    receipt: "e1b1a89c830a8452d1e0f60a0aa2e68bd0bd0eca80c61cf8eec215193b950783",
  },
  {
    number: 27,
    id: 51474844704,
    sha: "5abf52234d068adabe7d6592ae717614e4a79a9d",
    owner: "claude2",
    conclusion: "failure",
    micros: 144774,
    receipt: "d8e87b7bf4f494b218b1a6196d2b1ef0460eb9d43e6b9ffde8dceee14e395c2d",
  },
  {
    number: 28,
    id: 51586795933,
    sha: "09c765d9d917ae3e3df8a4a09a9a9829d5f52030",
    owner: "claude2",
    conclusion: "failure",
    micros: 366765,
    receipt: "005e53f96b7dd9bd23920946431633dfb7185d5e84b7ab15ca9e77a065623082",
  },
  {
    number: 29,
    id: 51619135807,
    sha: "120d6314ab737701279a3829f39f58485c3568f0",
    owner: "claude2",
    conclusion: "failure",
    micros: 0,
    receipt: "6a1ea82accfd397b2ac36e9af3d6d1de16343ce032ef2c7cfcc29ca13ca92bee",
  },
  {
    number: 30,
    id: 51628936344,
    sha: "a566d8a20b43099fe4caedc0b8410f0a94c1edb5",
    owner: "claude2",
    conclusion: "failure",
    micros: 29417,
    receipt: "08eeb8738a3df19f5c789e3cca63913eef9991332f88de9c192bae9d9086d63c",
  },
  {
    number: 31,
    id: 51640650761,
    sha: "e5f1f576deb84f389dda65fe25b93ac4ffe7d5c4",
    owner: "claude2",
    conclusion: "failure",
    micros: 42099,
    receipt: "8d0b7039f71c685a24d2c6cfc24419fc9693f393153fbc76b8711f1400e56a46",
  },
  {
    number: 32,
    id: 51658563376,
    sha: "401dba376f0864f2264e7dc1635da897465bee5f",
    owner: "claude2",
    conclusion: "failure",
    micros: 31080,
    receipt: "87f09966a62e5539a51ce1d5aec7bfad6d6c4acc017676f6c33cec855c5c4c31",
  },
]);

// Complete archived DEV-4 history (runs 1-34, final cumulative spend
// US$4.690760). DEV-5 verifies these entries stay unchanged and starts its
// own independent US$5 ledger from 0 at run 35.
export const dev4ArchivedRuns = Object.freeze([
  ...pinnedRuns,
  {
    number: 33,
    id: 51738461453,
    sha: "4000daf4e8f929e4c5f8d60692b33dc19a3eaed5",
    owner: "claude2",
    conclusion: "success",
    micros: 197_595,
  },
  {
    number: 34,
    id: 51744565970,
    sha: "b56eada438f2089a8507bb089889bd1737cc41a2",
    owner: "claude2",
    conclusion: "success",
    micros: 0,
  },
]);

function savedReceipt(run) {
  try {
    return gunzipSync(
      readFileSync(
        new URL(`receipts/${run.databaseId}.json.gz`, import.meta.url),
      ),
    );
  } catch {
    return null;
  }
}

function priceCall(call, run, scenario) {
  if (
    call.scenario !== scenario ||
    call.candidate_sha !== run.headSha ||
    Object.entries(profile).some(([key, value]) => call[key] !== value)
  )
    throw Error("budget_call_invalid");
  return callCost(call).cost_micros;
}

// A transcription probe places no call. Its cost is that of its judgments.
function receiptCost(receipt, run, expectedCases = DEV4_CASES) {
  if (receipt.mode === "transcription_probe") {
    if (receipt.calls.length !== 0 || receipt.passed !== false)
      throw Error("budget_receipt_invalid");
    const cost = probeCost(receipt.probe);
    if (receipt.run_micros !== cost) throw Error("budget_receipt_invalid");
    return cost;
  }
  if (receipt.probe !== undefined) throw Error("budget_receipt_invalid");
  let cost = 0;
  for (const [i, call] of receipt.calls.entries())
    cost += priceCall(call, run, expectedCases[i]);
  return cost;
}

// A live artifact always decides. The saved copy is read only when GitHub no
// longer has one, and either must match the same pinned bytes.
function pinnedCost(run, spent, { receiptFor, savedFor, jobsFor }) {
  const pin = pinnedRuns[run.number - 1];
  if (
    run.number !== pin?.number ||
    run.databaseId !== pin.id ||
    run.headSha !== pin.sha ||
    run.headBranch !== `${pin.owner}/${authorized.branch.split("/")[1]}` ||
    run.conclusion !== pin.conclusion
  )
    throw Error("budget_history_invalid");
  const live = receiptFor(run);
  if (!pin.receipt) {
    if (live != null || !hasNoSpendEvidence(jobsFor(run)))
      throw Error("budget_receipt_invalid");
    return 0;
  }
  const bytes = live ?? savedFor(run);
  if (
    bytes == null ||
    createHash("sha256").update(bytes).digest("hex") !== pin.receipt
  )
    throw Error("budget_receipt_invalid");
  // The bytes are the original. Recompute the cost anyway, and require each
  // receipt that carries totals to continue from the runs before it.
  const receipt = JSON.parse(bytes);
  const cost = receiptCost(receipt, run, DEV4_CASES);
  if (
    receipt.run_id !== String(run.databaseId) ||
    receipt.candidate_sha !== run.headSha ||
    cost !== pin.micros ||
    (receipt.prior_micros !== undefined &&
      (receipt.prior_micros !== spent ||
        receipt.cumulative_micros !== spent + cost))
  )
    throw Error("budget_receipt_invalid");
  return cost;
}

function assertMatchesDev4Archive(run) {
  const pin = dev4ArchivedRuns[run.number - 1];
  if (
    run.number !== pin?.number ||
    run.databaseId !== pin.id ||
    run.headSha !== pin.sha ||
    run.headBranch !== `${pin.owner}/${DEV4_BRANCH_SUFFIX}` ||
    run.conclusion !== pin.conclusion
  )
    throw Error("budget_history_invalid");
}

function validateDynamicReceipt(
  run,
  spent,
  receiptFor,
  jobsFor,
  expectedCases,
  { allowPrefix = false } = {},
) {
  const bytes = receiptFor(run);
  if (bytes == null) {
    if (!hasNoSpendEvidence(jobsFor(run)))
      throw Error("budget_receipt_invalid");
    return 0;
  }
  const receipt = JSON.parse(bytes);
  if (
    receipt.sim_channel !== "full_booking" ||
    receipt.run_id !== String(run.databaseId) ||
    receipt.candidate_sha !== run.headSha
  )
    throw Error("budget_receipt_invalid");
  // run.mjs only creates a call once corpus() (stage "synthesis", with the
  // caller's own "caller_check" sub-stage) finishes without throwing. A
  // receipt stuck at either stage, with no calls yet and the budget gate's
  // own prior/cumulative figures unchanged, proves gcloud never dialed —
  // the same zero-cost guarantee hasNoSpendEvidence gives a missing
  // receipt, so this stays the only pre-dial shortcut; every other stage
  // (including "calls" and "budget_stop") still requires a full receipt.
  if (
    receipt.stage === "midnight_guard" ||
    receipt.stage === "synthesis" ||
    receipt.stage === "caller_check"
  ) {
    if (
      !Array.isArray(receipt.calls) ||
      receipt.calls.length !== 0 ||
      receipt.run_micros !== 0 ||
      receipt.prior_micros !== receipt.cumulative_micros ||
      receipt.prior_micros !== spent
    )
      throw Error("budget_receipt_invalid");
    return 0;
  }
  if (!Array.isArray(receipt.calls)) throw Error("budget_receipt_invalid");
  if (
    receipt.calls_complete === false ||
    receipt.run_micros === null ||
    receipt.cumulative_micros === null
  )
    throw Error("budget_receipt_invalid");
  if (receipt.mode !== "transcription_probe") {
    const validLength = allowPrefix
      ? receipt.calls.length >= 1 &&
        receipt.calls.length <= expectedCases.length
      : receipt.calls.length === expectedCases.length;
    if (receipt.stage !== "finished" || !validLength)
      throw Error("budget_receipt_invalid");
  }
  if (receipt.calls.some((call) => call.budget_stop))
    throw Error("budget_call_invalid");
  return receiptCost(receipt, run, expectedCases);
}

function verifyPinnedDev5Receipt(run, pin, spent, { receiptFor, savedFor }) {
  if (
    run.number !== pin.number ||
    run.databaseId !== pin.id ||
    run.headSha !== pin.sha ||
    run.headBranch !== pin.branch ||
    run.conclusion !== pin.conclusion
  )
    throw Error("budget_history_invalid");
  if (pin.prior_micros !== undefined && spent !== pin.prior_micros)
    throw Error("budget_spend_mismatch");
  const live = receiptFor(run);
  const bytes = live ?? savedFor(run);
  if (bytes == null || (typeof bytes !== "string" && !Buffer.isBuffer(bytes)))
    throw Error("budget_receipt_invalid");
  if (createHash("sha256").update(bytes).digest("hex") !== pin.receipt)
    throw Error("budget_receipt_invalid");
  let receipt;
  try {
    receipt = JSON.parse(bytes);
  } catch {
    throw Error("budget_receipt_invalid");
  }
  const expectedPassed = pin.passed ?? false;
  const expectedCallsComplete = pin.calls_complete ?? false;
  const expectedCallsLength = pin.expected_calls ?? 1;
  if (
    !receipt ||
    receipt.sim_channel !== "full_booking" ||
    receipt.mode !== "full_booking" ||
    receipt.run_id !== String(pin.id) ||
    receipt.candidate_sha !== pin.sha ||
    receipt.stage !== "finished" ||
    receipt.passed !== expectedPassed ||
    receipt.calls_complete !== expectedCallsComplete ||
    receipt.unauthorized_mutation_observed !== false ||
    (pin.prior_micros !== undefined &&
      receipt.prior_micros !== pin.prior_micros) ||
    (pin.cumulative_micros !== undefined &&
      (receipt.cumulative_micros !== pin.cumulative_micros ||
        spent + pin.micros !== pin.cumulative_micros)) ||
    !Array.isArray(receipt.calls) ||
    receipt.calls.length !== expectedCallsLength
  )
    throw Error("budget_receipt_invalid");
  if (pin.unmetered_upper_bound === true) {
    const expectedStall =
      pin.expected_stall_code === undefined
        ? "handoff_wait"
        : pin.expected_stall_code;
    const stallValid =
      expectedStall === null
        ? receipt.calls[0]?.stall_code === undefined &&
          receipt.calls[0]?.diagnostics?.usage_flush_failed === true
        : receipt.calls[0]?.stall_code === expectedStall;
    if (
      receipt.run_micros !== null ||
      receipt.cumulative_micros !== null ||
      receipt.calls[0]?.cost_micros !== null ||
      receipt.calls[0]?.budget_stop !== true ||
      !stallValid ||
      typeof pin.evidence_readme_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(pin.evidence_readme_sha256)
    )
      throw Error("budget_receipt_invalid");
    return pin.micros;
  }
  if (receipt.calls.some((call) => call?.budget_stop))
    throw Error("budget_receipt_invalid");
  const cost = receiptCost(receipt, run, cases);
  if (cost !== pin.micros || receipt.run_micros !== pin.micros)
    throw Error("budget_receipt_invalid");
  return pin.micros;
}

// receiptFor returns the exact bytes of a live receipt, or null when GitHub
// no longer has one. It throws when it cannot tell.
export function priorSpend(
  env,
  runs,
  receiptFor,
  jobsFor,
  savedFor = savedReceipt,
  {
    dev5Auth = dev5Authorized,
    dev5PinnedTimeoutRun = dev5Auth === dev5Authorized
      ? dev5PinnedTimeoutRun35
      : null,
    dev5PinnedReceiptRuns = dev5Auth === dev5Authorized ? dev5PinnedRuns : [],
    dev5PinnedZeroSpend = dev5Auth === dev5Authorized
      ? dev5PinnedZeroSpendRuns
      : [],
  } = {},
) {
  const number = Number(env.GITHUB_RUN_NUMBER);
  // Accept any owner prefix for this task's branch suffix instead of a
  // literal match against the current branch, so a handoff to a new owner
  // does not invalidate the history of runs filed from the prior owner's
  // branch of the same task.
  const headRef = /^([a-z0-9]+)\/([a-z0-9-]+)$/.exec(
    String(env.GITHUB_HEAD_REF),
  );
  if (!headRef) throw Error("budget_history_invalid");
  const suffix = headRef[2];
  const isDev4 = suffix === DEV4_BRANCH_SUFFIX;
  const isDev5 = suffix === DEV5_BRANCH_SUFFIX;
  const branchPattern = new RegExp(`^[a-z0-9]+/${suffix}$`);

  if (isDev5) {
    if (
      !Number.isSafeInteger(number) ||
      number <= DEV4_ARCHIVED_LAST_RUN ||
      !dev5Auth ||
      !Number.isSafeInteger(dev5Auth.number) ||
      dev5Auth.number <= DEV4_ARCHIVED_LAST_RUN ||
      !Number.isSafeInteger(dev5Auth.micros) ||
      dev5Auth.micros < 0 ||
      number !== dev5Auth.number ||
      env.GITHUB_HEAD_REF !== dev5Auth.branch
    )
      throw Error("budget_run_unauthorized");
    const history = runs
      .filter((r) => r.number < number)
      .sort((a, b) => a.number - b.number);
    if (history.length !== number - 1) throw Error("budget_history_missing");
    // DEV-5's own ledger starts from 0 after DEV-4's archived run 34.
    const pinnedNumbers = new Set();
    const pinnedIds = new Set();
    if (dev5PinnedTimeoutRun) {
      if (
        !Number.isSafeInteger(dev5PinnedTimeoutRun.number) ||
        !Number.isSafeInteger(dev5PinnedTimeoutRun.id)
      )
        throw Error("budget_history_invalid");
      pinnedNumbers.add(dev5PinnedTimeoutRun.number);
      pinnedIds.add(dev5PinnedTimeoutRun.id);
    }
    if (Array.isArray(dev5PinnedReceiptRuns)) {
      for (const pin of dev5PinnedReceiptRuns) {
        if (
          !pin ||
          !Number.isSafeInteger(pin.number) ||
          !Number.isSafeInteger(pin.id) ||
          pinnedNumbers.has(pin.number) ||
          pinnedIds.has(pin.id)
        )
          throw Error("budget_history_invalid");
        pinnedNumbers.add(pin.number);
        pinnedIds.add(pin.id);
      }
    }
    if (Array.isArray(dev5PinnedZeroSpend)) {
      for (const pin of dev5PinnedZeroSpend) {
        if (
          !pin ||
          !Number.isSafeInteger(pin.number) ||
          !Number.isSafeInteger(pin.id) ||
          pinnedNumbers.has(pin.number) ||
          pinnedIds.has(pin.id)
        )
          throw Error("budget_history_invalid");
        pinnedNumbers.add(pin.number);
        pinnedIds.add(pin.id);
      }
    }
    const seenDatabaseIds = new Set();
    let spent = 0;
    for (const [index, run] of history.entries()) {
      if (
        run.number !== index + 1 ||
        run.attempt !== 1 ||
        run.status !== "completed" ||
        run.event !== "pull_request" ||
        !Number.isSafeInteger(run.databaseId) ||
        seenDatabaseIds.has(run.databaseId) ||
        !/^[a-f0-9]{40}$/.test(run.headSha)
      )
        throw Error("budget_history_invalid");
      seenDatabaseIds.add(run.databaseId);
      if (run.number <= DEV4_ARCHIVED_LAST_RUN) {
        assertMatchesDev4Archive(run);
        continue;
      }
      if (!branchPattern.test(run.headBranch)) {
        if (!hasNoSpendEvidence(jobsFor(run)))
          throw Error("budget_history_invalid");
        continue;
      }
      if (
        dev5PinnedTimeoutRun &&
        run.number === dev5PinnedTimeoutRun.number &&
        run.databaseId === dev5PinnedTimeoutRun.id &&
        run.headSha === dev5PinnedTimeoutRun.sha &&
        run.headBranch === dev5PinnedTimeoutRun.branch &&
        run.conclusion === dev5PinnedTimeoutRun.conclusion &&
        receiptFor(run) == null
      ) {
        spent += dev5PinnedTimeoutRun.micros;
        continue;
      }
      const pinnedReceipt = Array.isArray(dev5PinnedReceiptRuns)
        ? dev5PinnedReceiptRuns.find((pin) => pin?.number === run.number)
        : undefined;
      if (pinnedReceipt) {
        spent += verifyPinnedDev5Receipt(run, pinnedReceipt, spent, {
          receiptFor,
          savedFor,
        });
        continue;
      }
      const pinnedZeroSpend = Array.isArray(dev5PinnedZeroSpend)
        ? dev5PinnedZeroSpend.find((pin) => pin?.number === run.number)
        : undefined;
      if (pinnedZeroSpend) {
        if (
          run.databaseId !== pinnedZeroSpend.id ||
          run.headSha !== pinnedZeroSpend.sha ||
          run.headBranch !== pinnedZeroSpend.branch ||
          run.conclusion !== pinnedZeroSpend.conclusion
        )
          throw Error("budget_history_invalid");
        if (receiptFor(run) != null || !hasNoSpendEvidence(jobsFor(run)))
          throw Error("budget_receipt_invalid");
        continue;
      }
      spent += validateDynamicReceipt(run, spent, receiptFor, jobsFor, cases, {
        allowPrefix: true,
      });
    }
    if (spent !== dev5Auth.micros) throw Error("budget_spend_mismatch");
    return authorizeBudget(
      env.GITHUB_RUN_NUMBER,
      env.GITHUB_RUN_ATTEMPT,
      spent,
      { policy: DEV5_POLICY },
    );
  }

  const history = runs
    .filter((r) => r.number < number)
    .sort((a, b) => a.number - b.number);
  if (history.length !== number - 1) throw Error("budget_history_missing");

  const authorizedRun =
    number === authorized.number && env.GITHUB_HEAD_REF === authorized.branch;
  let spent = 0;
  for (const [index, run] of history.entries()) {
    if (
      run.number !== index + 1 ||
      run.attempt !== 1 ||
      run.status !== "completed" ||
      run.event !== "pull_request" ||
      !branchPattern.test(run.headBranch) ||
      !Number.isSafeInteger(run.databaseId) ||
      !/^[a-f0-9]{40}$/.test(run.headSha)
    )
      throw Error("budget_history_invalid");
    if (authorizedRun) {
      spent += pinnedCost(run, spent, { receiptFor, savedFor, jobsFor });
      continue;
    }
    if (
      run.number === 1 &&
      run.databaseId === buildFailure.id &&
      run.headSha === buildFailure.sha &&
      run.conclusion === "failure"
    )
      continue;
    const bytes = receiptFor(run);
    if (bytes == null) {
      if (!hasNoSpendEvidence(jobsFor(run)))
        throw Error("budget_receipt_invalid");
      continue;
    }
    const receipt = JSON.parse(bytes);
    if (
      receipt.sim_channel !== "full_booking" ||
      receipt.run_id !== String(run.databaseId) ||
      receipt.candidate_sha !== run.headSha
    )
      throw Error("budget_receipt_invalid");
    if (
      receipt.stage === "midnight_guard" ||
      receipt.stage === "synthesis" ||
      receipt.stage === "caller_check"
    ) {
      if (
        !Array.isArray(receipt.calls) ||
        receipt.calls.length !== 0 ||
        receipt.run_micros !== 0 ||
        receipt.prior_micros !== receipt.cumulative_micros ||
        receipt.prior_micros !== spent
      )
        throw Error("budget_receipt_invalid");
      continue;
    }
    const expectedCases =
      isDev4 || receipt.calls?.[0]?.scenario === DEV4_CASES[0]
        ? DEV4_CASES
        : cases;
    if (
      !Array.isArray(receipt.calls) ||
      (receipt.mode !== "transcription_probe" &&
        (receipt.stage !== "finished" ||
          receipt.calls.length !== expectedCases.length))
    )
      throw Error("budget_receipt_invalid");
    if (receipt.calls.some((call) => call.budget_stop))
      throw Error("budget_call_invalid");
    spent += receiptCost(receipt, run, expectedCases);
  }
  if (authorizedRun && spent !== authorized.micros)
    throw Error("budget_history_invalid");
  const budgetOptions = { policy: DEV4_POLICY };
  return authorizeBudget(
    env.GITHUB_RUN_NUMBER,
    env.GITHUB_RUN_ATTEMPT,
    spent,
    budgetOptions,
  );
}

const runGh = (...args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
  });

// Every request here is a read. A short outage must not use up the single
// authorized run number, so try three times before failing closed.
function attempt(read) {
  for (let tries = 1; ; tries++) {
    try {
      return read();
    } catch (error) {
      if (tries === 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, tries * 500);
    }
  }
}

export function evaluatePaidGate(
  env,
  {
    checkHistoryFn = checkHistory,
    assertMidnightFn = assertTaipeiMidnightMargin,
    dev5Auth = dev5Authorized,
  } = {},
) {
  if (env.NEEDS_RUN === "false") {
    return {
      allowPaid: false,
      outcome: "skipped_readme_only",
      priorMicros: null,
      message: "未撥打、未花費 (README-only push)",
    };
  }
  const runNumber = Number(env.GITHUB_RUN_NUMBER);
  const isDraft = env.PR_DRAFT === "true";
  const headRef = String(env.GITHUB_HEAD_REF ?? "");
  if (headRef.endsWith(`/${DEV5_BRANCH_SUFFIX}`)) {
    if (
      !Number.isSafeInteger(runNumber) ||
      !dev5Auth ||
      runNumber !== dev5Auth.number
    ) {
      if (isDraft) {
        return {
          allowPaid: false,
          outcome: "skipped_draft_unauthorized",
          priorMicros: null,
          message: "未撥打、未花費（草稿 PR 且流水號未放行）",
        };
      }
      throw Error("budget_run_unauthorized");
    }
    if (headRef !== dev5Auth.branch) throw Error("budget_run_unauthorized");
  }
  const spent = checkHistoryFn(env);
  assertMidnightFn();
  return {
    allowPaid: true,
    outcome: "authorized",
    priorMicros: spent,
    message: "已放行付費執行",
  };
}

// Run only on the hosted runner, before cloud auth. Never echo artifact data
// or gh output to the public log. Download by exact run ID and head SHA.
export function checkHistory(env, gh = runGh) {
  const headRef = String(env.GITHUB_HEAD_REF ?? "");
  if (
    headRef.endsWith(`/${DEV5_BRANCH_SUFFIX}`) &&
    (!Number.isSafeInteger(dev5Authorized.number) ||
      Number(env.GITHUB_RUN_NUMBER) !== dev5Authorized.number ||
      headRef !== dev5Authorized.branch)
  )
    throw Error("budget_run_unauthorized");
  const actions = `repos/${env.GITHUB_REPOSITORY}/actions/runs`;
  const runs = attempt(() =>
    JSON.parse(
      gh(
        "run",
        "list",
        "--workflow",
        "voice-full-booking-sim.yml",
        "--limit",
        env.GITHUB_RUN_NUMBER,
        "--json",
        "number,databaseId,attempt,status,event,headBranch,headSha,conclusion",
      ),
    ),
  );
  // Only GitHub's own artifact list can say that a receipt is gone. A failed
  // request or download is not evidence of expiry.
  const receiptFor = (run) =>
    attempt(() => {
      const { total_count, artifacts } = JSON.parse(
        gh("api", `${actions}/${run.databaseId}/artifacts?per_page=100`),
      );
      if (!Array.isArray(artifacts) || artifacts.length !== total_count)
        throw Error("budget_receipt_invalid");
      const name = `full-booking-${run.databaseId}-${run.headSha}`;
      const live = artifacts.filter((a) => a.expired !== true);
      if (!live.length) return null;
      if (live.length !== 1 || live[0].name !== name)
        throw Error("budget_receipt_invalid");
      const dir = mkdtempSync(join(env.RUNNER_TEMP, "voice-cost-"));
      try {
        gh(
          "run",
          "download",
          String(run.databaseId),
          "--name",
          name,
          "--dir",
          dir,
        );
        return readFileSync(join(dir, "receipt.json"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  const jobsFor = (run) =>
    attempt(() => JSON.parse(gh("api", `${actions}/${run.databaseId}/jobs`)))
      .jobs;
  return priorSpend(env, runs, receiptFor, jobsFor);
}
