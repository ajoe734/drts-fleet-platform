// Prepares one private PBX staging directory. sip-ua-preflight writes and checks
// the whole configuration. The templates then change for the formal Worker: it reads
// the dialled number from the Stasis arguments, and it needs a non-zero entity ID,
// which Asterisk cannot derive from a host with only loopback.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { applyConfig } from "../../sip-ua-preflight/apply-config.mjs";

export const ENTITY_ID = "02:00:00:00:00:01";

// No caller-supplied bind addresses or port numbers. systemname namespaces
// the ARI channel IDs used as admission keys on the same carrier account.
export const nodes = Object.freeze({
  primary: Object.freeze({
    entity: ENTITY_ID,
    sip: 15060,
    ari: 18088,
    relay: 18089,
    worker: 18091,
  }),
  standby: Object.freeze({
    entity: "02:00:00:00:00:02",
    sip: 15080,
    ari: 18188,
    relay: 18189,
    worker: 18191,
  }),
});

export function amendTemplate(text, from, to) {
  const parts = text.split(from);
  if (parts.length !== 2) throw new Error("Unexpected PBX staging template");
  return parts.join(to);
}

export function prepareStaging(root, { dnis, noload = [], node }) {
  if (node !== undefined && node !== "primary" && node !== "standby")
    throw new Error("Invalid isolated PBX node");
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
    `execincludes=no\nentityid=${node ? nodes[node].entity : ENTITY_ID}\n` +
      (node ? `systemname=${node}\n` : ""),
  );
  if (node === "standby") {
    amend(
      "pjsip.conf",
      "bind=127.0.0.1:15060\n",
      `bind=127.0.0.1:${nodes.standby.sip}\n`,
    );
    amend("http.conf", "bindport=18088\n", `bindport=${nodes.standby.ari}\n`);
    amend(
      "rtp.conf",
      "rtpstart=16010\nrtpend=16019\n",
      "rtpstart=16020\nrtpend=16029\n",
    );
  }
  if (noload.length) {
    amend(
      "modules.conf",
      "autoload=yes\n",
      `autoload=yes\n${noload.map((name) => `noload=${name}\n`).join("")}`,
    );
  }
}
