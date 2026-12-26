import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";

// Never materialize or execute the selected tree. In particular, neither
// git archive (export-ignore/subst) nor the index represents the raw blobs.
export function readSnapshot(sha: string, cwd: string) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("invalid_sha");
  function git(args: string[], input?: string) {
    return execFileSync(
      "git",
      ["--no-replace-objects", "-c", "protocol.allow=never", ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 30_000,
        maxBuffer: 32 * 1024 * 1024,
        input: input ?? "",
      },
    );
  }
  if (git(["cat-file", "-t", sha]).toString() !== "commit\n")
    throw new Error("not_commit");
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const entries = utf8
    .decode(git(["ls-tree", "--full-tree", "-rlz", sha]))
    .split("\0");
  if (entries.pop() !== "") throw new Error("truncated_tree");
  const files = new Map<string, string>();
  const assets: string[] = [];
  const batch: { file: string; oid: string; size: number }[] = [];
  let bytes = 0;
  function flush() {
    if (!batch.length) return;
    const result = git(
      ["cat-file", "--batch"],
      batch.map(({ oid }) => oid + "\n").join(""),
    );
    let offset = 0;
    for (const { file, oid, size } of batch) {
      const header = oid + " blob " + size + "\n";
      if (result.toString("ascii", offset, offset + header.length) !== header)
        throw new Error("wrong_blob");
      offset += header.length;
      const contents = result.subarray(offset, offset + size);
      offset += size;
      if (result[offset++] !== 10) throw new Error("truncated_blob");
      if (
        !isUtf8(contents) ||
        (contents.includes(0) && !/\.[cm]?[jt]sx?$/i.test(file))
      ) {
        if (
          !/\.(?:png|jpe?g|webp|gif|ico|wav|ulaw|otf|ttf|woff2?|pdf|zip|gz|keystore|jar)$/i.test(
            file,
          )
        )
          throw new Error("binary_source");
        assets.push(file);
      } else {
        files.set(file, utf8.decode(contents));
      }
    }
    if (offset !== result.length) throw new Error("extra_blobs");
    batch.length = bytes = 0;
  }
  for (const entry of entries) {
    const match =
      /^100(?:644|755) blob ([0-9a-f]{40}) +(\d+)\t([^\p{Cc}]+)$/u.exec(entry);
    if (!match) throw new Error("unsupported_entry");
    const size = Number(match[2]);
    if (bytes + size > 24 * 1024 * 1024) flush();
    batch.push({ oid: match[1]!, file: match[3]!, size });
    bytes += size;
  }
  flush();
  if (files.size + assets.length !== entries.length || !files.size)
    throw new Error("incomplete_tree");
  return { files, assets };
}
