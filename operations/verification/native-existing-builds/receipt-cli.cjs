/* eslint-disable @typescript-eslint/no-require-imports -- standalone CommonJS CLI */
const {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} = require("node:fs");

/** @param {string | undefined} path */
function readInput(path) {
  if (!path) throw new Error();
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** @param {string | undefined} path */
function readJson(path) {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(readInput(path)),
  );
}

function main() {
  const command = process.argv[2];
  const { PD01_RECEIPT_FILE, PD01_INDEX_FILE, PD01_EXPECTATIONS_FILE } =
    process.env;
  if (
    process.argv.length !== 3 ||
    (command !== "export" && command !== "verify") ||
    !PD01_INDEX_FILE
  )
    throw new Error();

  const bytes = readInput(PD01_RECEIPT_FILE);
  if (command === "export") {
    const { createPublicReceiptIndex } = require("./public-receipt-index.cjs");
    const index = createPublicReceiptIndex(bytes);
    if (index.status !== "pair_indexed") throw new Error();
    // Exclusive creation also refuses symlinks and aliases of the original.
    writeFileSync(PD01_INDEX_FILE, JSON.stringify(index) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return;
  }

  const {
    verifyControlledReceiptBinding,
  } = require("./controlled-receipt-binding.cjs");
  const retained = readJson(PD01_INDEX_FILE);
  const expected = readJson(PD01_EXPECTATIONS_FILE);
  // A standalone three-field document prevents a receipt with embedded
  // expectations from serving as its own reference. The verifier checks values.
  if (Object.keys(expected).length !== 3) throw new Error();
  const result = verifyControlledReceiptBinding(bytes, retained, expected);
  if (result.status !== "binding_matched") throw new Error();
}

if (require.main === module) {
  try {
    main();
  } catch {
    // Filesystem and JSON errors can contain paths and private input fragments.
    process.exitCode = 1;
    process.stderr.write("RECEIPT_FAILED\n");
  }
}
