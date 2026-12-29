import { pathToFileURL } from "node:url";
import {
  auditInventory,
  dispositionFile,
  inventoryFile,
  manifestFile,
} from "./cleanup-a03-inventory";
import { auditReferences } from "./cleanup-a03-references";
import { readSnapshot } from "./cleanup-a03-snapshot";

export function runCleanup(args: string[], cwd = process.cwd()) {
  const [sha, option, expected] = args;
  if (
    !sha ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    !(
      args.length === 1 ||
      (args.length === 3 && option === "--expect" && expected === sha)
    )
  )
    return {
      status: 2,
      stdout: "",
      stderr: '{"error":"invalid_or_mismatched_sha"}\n',
    };
  try {
    const { files, assets } = readSnapshot(sha, cwd);
    const inventory = auditInventory(files);
    const references = auditReferences(files, assets);
    const issues = [...inventory.issues, ...references.issues];
    const report = {
      sha,
      case_id: "VA-A03",
      independent_review_required: true,
      full_acceptance_pass_credit: false,
      textFiles: files.size,
      binaryAssets: assets.length,
      inventoryFile,
      dispositionFile,
      manifestFile,
      inventory: inventory.rows,
      ...references,
      issues,
    };
    return {
      status: issues.length || references.unresolved.length ? 1 : 0,
      stdout: JSON.stringify(report) + "\n",
      stderr: "",
    };
  } catch {
    return {
      status: 2,
      stdout: "",
      stderr: '{"error":"snapshot_or_scan_failed"}\n',
    };
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const result = runCleanup(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
