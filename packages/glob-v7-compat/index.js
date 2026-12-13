'use strict';

// Drop-in replacement for the legacy `glob@7.x` entrypoint, backed by the
// patched glob@14.0.6 engine so GHSA-c6wh-w8c3-cv3g (audit ID 1251594) cannot
// be reached through callers still pinned to glob@7.x. Only the surface
// actually exercised by those callers is implemented: the Node-style
// callback form, `.sync`, and `.hasMagic`. glob@7-only options that have no
// equivalent in the modern engine (`silent` and other legacy caching knobs)
// are accepted and dropped rather than passed through, since they only ever
// affected logging/caching, never which paths matched.
//
// glob@7 sorted results by default via `a.localeCompare(b, 'en')`
// (see glob@7's lib/common.js `alphasort`); `nosort` opted out of that.
// glob@9+ dropped the `nosort` option and returns filesystem walk order
// instead. To avoid silently reordering output for callers that rely on the
// old default (e.g. deterministic codegen file lists), this replicates
// glob@7's default comparator unless the caller explicitly passed
// `nosort: true`.
const glob = require('glob');

const LEGACY_ONLY_OPTIONS = new Set([
  'silent',
  'strict',
  'nounique',
  'nocomment',
  'nonegate',
  'debug',
  'sync',
  'cache',
  'statCache',
  'symlinks',
  'realpathCache',
  'cwdStandin',
]);

function translateOptions(options) {
  const translated = {};
  for (const [key, value] of Object.entries(options || {})) {
    if (key === 'nosort' || LEGACY_ONLY_OPTIONS.has(key)) continue;
    translated[key] = value;
  }
  return translated;
}

function alphasort(a, b) {
  return a.localeCompare(b, 'en');
}

function applyLegacyOrdering(matches, options) {
  if (options && options.nosort) return matches;
  return [...matches].sort(alphasort);
}

function sync(pattern, options) {
  return applyLegacyOrdering(glob.sync(pattern, translateOptions(options)), options);
}

function hasMagic(pattern, options) {
  return glob.hasMagic(pattern, { ...translateOptions(options), magicalBraces: true });
}

function globCompat(pattern, options, cb) {
  if (typeof options === 'function') {
    cb = options;
    options = {};
  }
  if (typeof cb !== 'function') {
    throw new TypeError(
      '@drts/glob-v7-compat requires a callback; use glob.sync() for synchronous matching',
    );
  }
  glob.glob(pattern, translateOptions(options)).then(
    (matches) => cb(null, applyLegacyOrdering(matches, options)),
    (err) => cb(err),
  );
}

globCompat.glob = globCompat;
globCompat.sync = sync;
globCompat.hasMagic = hasMagic;

module.exports = globCompat;
