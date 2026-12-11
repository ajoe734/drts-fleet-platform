import { describe, expect, it } from 'vitest';
import { candidateSha, replayCase, selectedCases } from './replay';

describe('source driven offline replay', () => {
  it('executes C02 production confirmation and rejects reordered input / corrupted output', async () => {
    const c = selectedCases().find(c => c.case_id === 'VA-C02')!;
    expect((await replayCase(c, candidateSha())).status).toBe('partial');
    const reordered = await replayCase(c, candidateSha(), { input: c => { c.reproducible_inputs.turns_or_steps.reverse(); } });
    expect(reordered.status).toBe('failed');
    const broken = await replayCase(c, candidateSha(), { observation: o => { if(o.tool === 'respond_to_confirmation') (o.output as { outcome: string }).outcome = 'rejected'; } });
    expect(broken.status).toBe('failed');
  });
});
