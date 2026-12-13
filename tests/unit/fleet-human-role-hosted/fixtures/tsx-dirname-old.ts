/**
 * Reproduces the historical bug verbatim: fleet-human-roles.ts used to
 * resolve mailbox-invite.py via `path.resolve(import.meta.dirname, ...)`.
 * Under tsx's CJS launch mode `import.meta.dirname` is undefined, so this
 * throws the same TypeError the real job hit in CI run 47081953916/job
 * 144167911817 step 15, before any mailbox/session/fixture call is made.
 */
import path from "node:path";

const resolved = path.resolve(import.meta.dirname, "sibling-marker.txt");
process.stdout.write(JSON.stringify({ resolved }));
