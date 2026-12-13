/**
 * Exercises the real fix: fleet-human-roles.ts now resolves mailbox-invite.py
 * through protocol.ts's resolveSiblingScriptPath(import.meta.url, ...), which
 * stays populated under tsx's CJS launch mode. Reads the sibling marker file
 * back to prove the resolved path actually points at this fixture directory.
 */
import { readFileSync } from "node:fs";
import { resolveSiblingScriptPath } from "../../../e2e/fleet-human-role-hosted/protocol";

const resolved = resolveSiblingScriptPath(import.meta.url, "./sibling-marker.txt");
const content = readFileSync(resolved, "utf-8");
process.stdout.write(JSON.stringify({ resolved, content }));
