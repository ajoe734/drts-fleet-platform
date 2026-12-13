import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');
const sourcePath = root + '/apps/voice-media-worker/src/server/native-voice-route.ts';
const auditedSourceSha256 = 'f46fa9b2a3299492c5f4b5ac3f42984e23be0cfc4b18dea0269df3fd7c4bd68b';
const observedSourceSha256 = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
if (observedSourceSha256 !== auditedSourceSha256) {
  throw new Error('This diagnostic records the audited source only; source has changed. Review the new candidate before reusing its findings.');
}
// The subject is the production NativeVoiceCallRoute class, loaded directly
// from the reviewed checkout. Only the external contract registry and PBX /
// provider / API I/O ports are test doubles. No scheduler logic is copied.
const contracts = 'data:text/javascript,' + encodeURIComponent(`export const VOICE_AGENT_TOOL_REGISTRY = {
  list_bookings: { concurrency: 'parallel_read' },
  prepare_callback: { concurrency: 'serialized_state' }
};`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@drts/contracts') return { url: contracts, shortCircuit: true };
    // Node's TS stripper retains `import { type X }` as a side-effect import;
    // there is no value dependency here in the original TypeScript.
    if (specifier === '../dialogue/call-turn-coordinator' && context.parentURL?.endsWith('/native-voice-route.ts')) {
      return { url: 'data:text/javascript,export{};', shortCircuit: true };
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const base = new URL(specifier, context.parentURL);
      if (!existsSync(fileURLToPath(base)) && existsSync(fileURLToPath(base) + '.ts')) {
        return { url: base.href + '.ts', shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      const source = readFileSync(fileURLToPath(url), 'utf8');
      return { format: 'module', source: stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: url }), shortCircuit: true };
    }
    return nextLoad(url, context);
  }
});

const { NativeVoiceCallRoute } = await import(pathToFileURL(root + '/apps/voice-media-worker/src/server/native-voice-route.ts'));

async function runSequence(sequence) {
  let listener;
  const started = [];
  const submitted = [];
  let responses = 0;
  const duplex = {
    candidateId: 'probe', supportsInputTranscript: false,
    isConnected: () => true, isTerminated: () => false,
    onEvent(fn) { listener = fn; return () => {}; },
    async connect() {}, async reconnect() {},
    sendAudioFrame() {}, commitInput() {}, clearInput() {},
    cancelResponse() {}, async truncate() {}, terminate() {},
    submitToolResult(callId) { submitted.push(callId); },
    requestResponse() { responses++; }
  };
  const route = new NativeVoiceCallRoute({
    sessionId: 'probe-session', scopeId: 'probe-scope', principalId: 'probe-ai',
    pbx: { sendAudio() {}, flush() {} }, outputSampleRateHz: 8000,
    createDuplexSession: () => duplex,
    executeToolCall: async (proposal, callId) => {
      started.push(callId);
      return { tool: proposal.name, outcome: 'ok', data: {}, correlation_ref: callId };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < sequence.length; i++) {
    const name = sequence[i] === 'R' ? 'list_bookings' : 'prepare_callback';
    listener({ kind: 'tool_proposal', responseId: 'response', itemId: 'item-' + i, callId: sequence[i] + i,
      proposal: { name, args: name === 'list_bookings' ? {} : { contact_ref: 'contact', callback_window: 'tomorrow', pending_goal: 'callback' } } });
  }
  // Callbacks above resolve immediately. Twenty event-loop ticks are ample;
  // a deadlock is a promise dependency cycle, not external latency.
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  const result = { sequence: sequence.join(''), started, submitted, responses, pending: route.activeToolExecutions };
  route.close();
  return result;
}
console.log(JSON.stringify({
  subject: 'apps/voice-media-worker/src/server/native-voice-route.ts',
  sha: 'f9ce8667831d729ad844510eee87c0a773b56713',
  source_sha256: observedSourceSha256,
  runtime: process.version,
  evidence_kind: 'production_class_probe_with_mocked_io',
  interpretation: 'Diagnostic completed; MR and RMR deadlocks are observed failures, not acceptance passes',
  scenarios: await Promise.all([runSequence(['R','R','M']), runSequence(['M','R']), runSequence(['R','M','R'])])
}, null, 2));
