# @drts/glob-v7-compat

Legacy `glob@7.x` entrypoint (callback form, `.sync`, `.hasMagic`), implemented
over the patched `glob@14.0.6` engine.

## Why

[GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g)
(audit ID 1251594, CVE-2026-144291) is fixed in `glob@14.0.6`, which the
repository already pins via the `glob@>=13.0.0 <14.0.6` override. Seven
direct dependents still request `glob@^7.x` and therefore resolve the
vulnerable `glob@7.2.3`, outside that override's range:

- `@react-native/codegen@0.81.5`
- `archiver-utils@2.1.0`
- `archiver-utils@3.0.4`
- `react-native@0.81.5`
- `rimraf@2.7.1`
- `rimraf@3.0.2`
- `test-exclude@6.0.0`

`glob@9+` is a full rewrite: it dropped the callback API entirely and
`require('glob')` is no longer directly callable. These seven consumers use
exactly three call shapes — the Node-style callback form (`rimraf`, and
`test-exclude` via `util.promisify`), `.sync()`, and `.hasMagic()` — all of
which this package re-implements over the secure engine so each caller keeps
working unchanged. It also replicates glob@7's default result ordering
(`a.localeCompare(b, 'en')`, see glob@7's `lib/common.js` `alphasort`) unless
the caller passes `nosort: true`, since glob@9+ dropped `nosort` and returns
raw filesystem walk order instead.

Root `package.json` redirects each of the seven consumers above to this
package via a per-dependent `pnpm.overrides` entry (`"<consumer>@<version>>glob":
"file:packages/glob-v7-compat"`), rather than a blanket `glob@7.x` override.
Any *other* future dependency that happens to request `glob@7.x` is not
redirected to this shim and resolves the real `glob@7.x` package normally;
the repository's existing dependency audit gate
(`tools/ci/dependency_security.py`) then flags that resolution as an
unexcepted affected version for GHSA-c6wh-w8c3-cv3g / audit ID 1251594,
the same way it does today, rather than this shim silently papering over
surface (streams, the `Glob` event-emitter class, etc.) it does not
implement.
