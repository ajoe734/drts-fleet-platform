import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.argv[2];
if (!root) throw new Error('Pass the audited repository root as the first argument.');
const sourcePath = root + '/apps/voice-media-worker/src/server/native-voice-route.ts';
const auditedSourceSha256 = 'e91d5c008884b6a3fd4bc4ab18c5f33689f5793ccc7c1ddbeacae63a5e0338e5';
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


// R02 re-verification. Preserves RRM/MR/RMR and adds finite mixed-batch,
// duplicate-call, tool-error and close-in-flight cases. No scheduler copy.
async function runScenario(name, calls, options = {}) {
  let listener;
  const events = [];
  const submitted = [];
  let responses = 0;
  let release;
  const gate = options.closeMid ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
  const duplex = {
    candidateId: 'probe', supportsInputTranscript: false,
    isConnected: () => true, isTerminated: () => false,
    onEvent(fn) { listener = fn; return () => {}; },
    async connect() {}, async reconnect() {},
    sendAudioFrame() {}, commitInput() {}, clearInput() {},
    cancelResponse() {}, async truncate() {}, terminate() {},
    submitToolResult(callId, result) { submitted.push({callId, outcome: result.outcome}); },
    requestResponse() { responses++; }
  };
  const route = new NativeVoiceCallRoute({
    sessionId: 'probe-session', scopeId: 'probe-scope', principalId: 'probe-ai',
    pbx: { sendAudio() {}, flush() {} }, outputSampleRateHz: 8000,
    createDuplexSession: () => duplex,
    executeToolCall: async (proposal, callId) => {
      events.push('start:' + callId);
      await gate;
      if (callId === options.throwCall) {
        events.push('throw:' + callId);
        throw new Error('bounded external executor fault');
      }
      events.push('end:' + callId);
      return {tool: proposal.name, outcome:'ok', data:{}, correlation_ref:callId};
    }
  });
  const ticks = async n => { for(let i=0;i<n;i++) await new Promise(resolve => setImmediate(resolve)); };
  await ticks(1);
  for (const [kind, callId] of calls) {
    const toolName = kind === 'R' ? 'list_bookings' : 'prepare_callback';
    listener({kind:'tool_proposal', responseId:'response', itemId:'item-' + callId, callId,
      proposal:{name:toolName,args:toolName==='list_bookings'?{}:{contact_ref:'contact',callback_window:'tomorrow',pending_goal:'callback'}}});
  }
  if(options.closeMid) {
    await ticks(5);
    route.close();
    release();
  }
  await ticks(25);
  const uniqueCalls = [...new Set(calls.map(([,id]) => id))];
  const expectedSubmitted = options.closeMid ? [] : uniqueCalls.map(callId => ({callId,outcome:callId===options.throwCall?'unavailable':'ok'}));
  const expectedResponses = options.closeMid ? 0 : 1;
  const checks = {
    submitted_order_and_outcome: JSON.stringify(submitted)===JSON.stringify(expectedSubmitted),
    one_response_after_batch_or_none_when_closed: responses===expectedResponses,
    no_pending_executions: route.activeToolExecutions===0,
    mutation_barriers: true,
  };
  if (!options.closeMid) {
    const unique = [...new Map(calls.map(([kind,id])=>[id,[kind,id]])).values()];
    for(let i=0;i<unique.length;i++) {
      for(let j=i+1;j<unique.length;j++) {
        if(unique[i][0]==='M'||unique[j][0]==='M') {
          const before = events.indexOf((unique[i][1]===options.throwCall?'throw:':'end:')+unique[i][1]);
          const after = events.indexOf('start:'+unique[j][1]);
          if(before<0||after<=before) checks.mutation_barriers=false;
        }
      }
    }
  }
  const result={name,calls,events,submitted,responses,pending:route.activeToolExecutions,checks,passed:Object.values(checks).every(Boolean)};
  route.close();
  return result;
}
const scenarios=[];
scenarios.push(await runScenario('RRM',[['R','R0'],['R','R1'],['M','M2']]));
scenarios.push(await runScenario('MR',[['M','M0'],['R','R1']]));
scenarios.push(await runScenario('RMR',[['R','R0'],['M','M1'],['R','R2']]));
scenarios.push(await runScenario('RMRM',[['R','R0'],['M','M1'],['R','R2'],['M','M3']]));
scenarios.push(await runScenario('duplicate-call-id',[['M','dup-m'],['M','dup-m'],['R','dup-r'],['R','dup-r']]));
scenarios.push(await runScenario('mutation-error-then-read',[['M','M0'],['R','R1']],{throwCall:'M0'}));
scenarios.push(await runScenario('close-in-flight',[['M','M0'],['R','R1']],{closeMid:true}));
const passed=scenarios.every(s=>s.passed);
console.log(JSON.stringify({
  subject:'apps/voice-media-worker/src/server/native-voice-route.ts',
  sha:'56aa5fa16f571559016e13d3b6448fb303658cfc',
  source_sha256:observedSourceSha256,
  runtime:process.version,
  evidence_kind:'production_class_probe_with_mocked_io',
  original_probe:'docs/04-uat/evidence/voice-llm-redesign-20261208-scheduler-probe.mjs (unchanged)',
  interpretation:'R02 finite scheduler re-verification only. Not Node 22 project CI, live-provider, PBX or PSTN acceptance.',
  passed,
  scenarios
},null,2));
if(!passed) process.exitCode=1;
