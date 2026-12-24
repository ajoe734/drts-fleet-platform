// Prepares one private PBX staging directory. sip-ua-preflight writes and checks
// the whole configuration. Two values then change for the formal Worker: it reads
// the dialled number from the Stasis arguments, and it needs a non-zero entity ID,
// which Asterisk cannot derive from a host with only loopback.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { applyConfig } from "../../sip-ua-preflight/apply-config.mjs";

export const ENTITY_ID = "02:00:00:00:00:01";

export function amendTemplate(text, from, to) {
  const parts = text.split(from);
  if (parts.length !== 2) throw new Error("Unexpected PBX staging template");
  return parts.join(to);
}

export function prepareStaging(root, { dnis, noload = [] }) {
  // seedVoiceAudioRun makes a DNIS of up to 42 digits from a 128-bit run ID.
  if (!/^\d{3,42}$/u.test(dnis)) throw new Error("Invalid synthetic DNIS");
  if (!noload.every((name) => /^[a-z0-9_]+\.so$/u.test(name))) {
    throw new Error("Invalid module name");
  }
  applyConfig(root);
  // An installed Asterisk has this directory, the package does not. Without it
  // ARI answers a request for the stored recordings with an error, not a list.
  mkdirSync(`${root}/spool/recording`, { mode: 0o700, recursive: true });
  const amend = (file, from, to) => {
    const path = `${root}/etc/${file}`;
    writeFileSync(path, amendTemplate(readFileSync(path, "utf8"), from, to));
  };
  amend(
    "extensions.conf",
    "Stasis(media-spike,caller)",
    `Stasis(media-spike,${dnis},\${CALLERID(num)})`,
  );
  amend(
    "asterisk.conf",
    "execincludes=no\n",
    `execincludes=no\nentityid=${ENTITY_ID}\n`,
  );
  if (noload.length) {
    amend(
      "modules.conf",
      "autoload=yes\n",
      `autoload=yes\n${noload.map((name) => `noload=${name}\n`).join("")}`,
    );
  }
}
