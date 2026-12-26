// R03 bounded diagnostic. Run from the audited repository root:
// timeout 20s node /absolute/path/to/voice-llm-redesign-20261209-r03-native-readiness-probe.mjs
// Loads the actual production functions; no application logic is copied.
// Unused imports of server.ts and native-confirmation-wiring.ts are stubs
// which throw if called. No server, native provider, PBX, API, or DB starts.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const expected = 'f0cc6fb1115e9faf3c0ccaacb9253621e7e0ddf5';
const observed = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (observed !== expected) throw new Error('Audited checkout changed');
const paths = {
  server: root + '/apps/voice-media-worker/src/server.ts',
  composition: root + '/apps/voice-media-worker/src/server/provider-composition.ts',
  renderer: root + '/apps/voice-media-worker/src/server/native-confirmation-wiring.ts',
};
const namesByKey = new Map();
const stubs = new Map();
for (const path of [paths.server, paths.renderer]) {
  const code = stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'transform' });
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
    if (path === paths.server && (
      m[2] === './server/provider-composition' ||
      m[2] === './server/native-confirmation-wiring'
    )) continue;
    const key = pathToFileURL(path).href + '|' + m[2];
    const names = namesByKey.get(key) || new Set();
    for (const s of m[1].split(',').map(s => s.trim()).filter(Boolean)) {
      names.add(s.split(/\s+as\s+/)[0].trim());
    }
    namesByKey.set(key, names);
  }
}
for (const [key, names] of namesByKey) {
  stubs.set(key, 'data:text/javascript,' + encodeURIComponent([...names].map(n =>
    `export const ${n}=function(){throw new Error('Unused module-loading dependency called: ${n}')};`
  ).join('\n')));
}
// Keep server.ts's CommonJS CLI guard false while importing as ESM.
globalThis.require = { main: {} };
globalThis.module = {};
registerHooks({
  resolve(specifier, context, next) {
    const stub = stubs.get(context.parentURL + '|' + specifier);
    if (stub) return { url: stub, shortCircuit: true };
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const base = new URL(specifier, context.parentURL);
      if (!existsSync(fileURLToPath(base)) && existsSync(fileURLToPath(base) + '.ts')) {
        return { url: base.href + '.ts', shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      return {
        format: 'module',
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }),
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});
const { composeVoiceMediaProviders } = await import(pathToFileURL(paths.composition));
const { createRuntimeConfirmationWavRenderer } = await import(pathToFileURL(paths.renderer));
const { computeVoiceRuntimeReadiness } = await import(pathToFileURL(paths.server));
const rows = [];
for (const env of [
  { NODE_ENV: 'production', DRTS_ENV: 'development' },
  { NODE_ENV: 'production', DRTS_ENV: 'production' },
  { NODE_ENV: 'development', VOICE_MEDIA_PROVIDER_NAME: 'sandbox' },
]) {
  const c = composeVoiceMediaProviders({ env });
  const renderer = createRuntimeConfirmationWavRenderer(c.providerFactory, c.productionCapable);
  const readiness = computeVoiceRuntimeReadiness({
    legacyCompositionCapable: c.productionCapable,
    legacyNotCapableReason: c.notCapableReason,
    nativeRouteEnabled: true,
    hasNativeDuplexSessionFactory: true,
    hasPbxGateway: true,
    hasVoiceApiClient: true,
  });
  rows.push({ env, legacyCompositionCapable: c.productionCapable,
    rendererPresent: typeof renderer === 'function',
    readinessProductionCapable: readiness.productionCapable });
}
console.log(JSON.stringify({
  sha: observed,
  runtime: process.version,
  evidence: 'production_helpers_with_unused_module_loading_dependencies_stubbed',
  actualProductionFunctions: ['composeVoiceMediaProviders', 'createRuntimeConfirmationWavRenderer', 'computeVoiceRuntimeReadiness'],
  source_sha256: Object.fromEntries(Object.entries(paths).map(([k,p]) => [k, createHash('sha256').update(readFileSync(p)).digest('hex')])),
  rows,
  limits: 'No main/server, API, PBX, DB, native provider, renderer TTS, or sockets started; readiness capability inputs hypothetical true. No application logic copied.',
}, null, 2));
