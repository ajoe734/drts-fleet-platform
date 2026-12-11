import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { VoiceProposalEffect } from '@drts/contracts';
import { confirmationSeam, type Observation } from './seams';

export const SOURCE = 'tests/fixtures/voice-customer-service/cases-86.json';
export type Step = { step: number; actor_or_layer: string; modality: string; content_or_event: string; source_utterance_ref?: string; event_ref?: string; barge_in_offset_ms?: number };
export type Case = { case_id: string; group: string; full_acceptance_owner: string; required_evidence_levels: string[];
  required_environment: { telephony_pbx: string }; data_provenance: { real_human_audio_status: string };
  reproducible_inputs: { session_setup: { identity_grant_state: string; pre_existing_fixtures: string[] }; turns_or_steps: Step[]; expected_tools: string[]; expected_proposal_effects: VoiceProposalEffect[] };
  expected_effects: Record<string, string>; negative_cases: string[]; critical_evidence_keys: string[] };
export function selectedCases(): Case[] {
  return JSON.parse(readFileSync(SOURCE, 'utf8')).cases.filter((c: Case) => c.required_environment.telephony_pbx === 'test_line_or_sip_playback');
}
export type Assertion = { check: string; passed: boolean; observed: unknown; expected: unknown };
export type Pending = { kind: 'missing_data' | 'unsupported_replay' | 'runtime_resource'; detail: string; step?: number };
export type StepResult = { source: Step; observations: Observation[]; assertions: Assertion[]; pending: Pending[] };
export type ReplayResult = { candidate_sha: string; case_id: string; owner: string; evidence_class: 'D1_replay_non_gating';
  status: 'partial' | 'failed' | 'not_run'; full_service_still_unverified: true;
  steps: StepResult[]; assertions: Assertion[]; pending: Pending[];
  expected_tools: string[]; expected_effects: Record<string, string>; negative_cases: string[]; critical_evidence_keys: string[] };
export type Mutations = { input?: (c: Case) => void; observation?: (o: Observation) => void; omitEvidence?: boolean };
export function candidateSha() { return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
export function hash(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
export function check(check: string, observed: unknown, expected: unknown): Assertion {
  return { check, passed: JSON.stringify(observed) === JSON.stringify(expected), observed, expected };
}

/** Small first executable slice: original C02 readback and utterance sequence. */
export async function replayCase(original: Case, sha: string, mutation: Mutations = {}): Promise<ReplayResult> {
  const c = structuredClone(original);
  mutation.input?.(c);
  const seam = confirmationSeam();
  const steps: StepResult[] = [];
  for (const step of c.reproducible_inputs.turns_or_steps) {
    const row: StepResult = { source: step, observations: [], assertions: [], pending: [] };
    steps.push(row);
    const observe = (tool: string, input: unknown, output: unknown) => {
      const o: Observation = { tool, input, output, effects: structuredClone(seam.effects) };
      mutation.observation?.(o); row.observations.push(o); return o;
    };
    if (c.case_id === 'VA-C02') {
      if (step.modality === 'authoritative_readback') {
        seam.seed('create_booking', 'synthetic-c02', step.content_or_event);
        observe('present_confirmation', { source: step.event_ref }, await seam.present());
        observe('readback_completed', { source: step.event_ref }, await seam.playback(step.step));
      } else if (step.source_utterance_ref && seam.current()) {
        const result = await seam.respond(step.source_utterance_ref, step.step, 'confirm', { evidence: !mutation.omitEvidence });
        const o = observe('respond_to_confirmation', { source: step.source_utterance_ref }, result);
        row.assertions.push(check('post-readback confirmation accepted', (o.output as { outcome: string }).outcome, 'ok'));
        row.assertions.push(check('one boundary invocation, no duplicate order command', o.effects.length, 1));
      } else row.pending.push({ kind: 'unsupported_replay', detail: 'Natural utterance interpretation / location preparation pending', step: step.step });
    } else row.pending.push({ kind: 'unsupported_replay', detail: `Adapter pending for ${step.modality}`, step: step.step });
  }
  const assertions = [check('source step sequence and content preserved', c.reproducible_inputs.turns_or_steps, original.reproducible_inputs.turns_or_steps), ...steps.flatMap(s => s.assertions)];
  return { candidate_sha: sha, case_id: c.case_id, owner: c.full_acceptance_owner, evidence_class: 'D1_replay_non_gating',
    status: assertions.some(a => !a.passed) ? 'failed' : steps.some(s => s.observations.length) ? 'partial' : 'not_run',
    full_service_still_unverified: true, steps, assertions, pending: steps.flatMap(s => s.pending),
    expected_tools: original.reproducible_inputs.expected_tools, expected_effects: original.expected_effects,
    negative_cases: original.negative_cases, critical_evidence_keys: original.critical_evidence_keys };
}
