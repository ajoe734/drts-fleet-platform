/* eslint-disable @typescript-eslint/no-require-imports -- standalone CommonJS module */
const { execFileSync } = require("node:child_process");
const { X509Certificate } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ONE_CERTIFICATE =
  /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/;
const MIN_RSA_BITS = 3072;

/**
 * Accept one current RSA certificate and nothing else, so a missing or unusable
 * recipient stops the lookup before EAS is called.
 * @param {string | undefined} value PEM text.
 */
function readRecipient(value) {
  try {
    const pem = String(value ?? "").trim();
    if (!ONE_CERTIFICATE.test(pem)) throw new Error();
    const { publicKey, validFrom, validTo } = new X509Certificate(pem);
    const now = Date.now();
    if (
      publicKey.asymmetricKeyType === "rsa" &&
      (publicKey.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS &&
      Date.parse(validFrom) <= now &&
      now < Date.parse(validTo)
    )
      return pem;
  } catch {
    // A misconfigured variable could hold a private key. Never quote it.
  }
  throw new Error("INVALID_RECIPIENT");
}

/**
 * Encrypt exact bytes to one recipient as DER CMS. AES-256-GCM is authenticated,
 * so decryption also detects changed ciphertext, which CBC would not.
 * @param {Buffer} bytes
 * @param {string} recipient PEM from readRecipient.
 */
function sealReceipt(bytes, recipient) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-recipient-"));
  try {
    const certificate = path.join(dir, "recipient.pem");
    fs.writeFileSync(certificate, recipient);
    // The plaintext goes through a pipe and never reaches the disk.
    return execFileSync(
      "openssl",
      [
        ...["cms", "-encrypt", "-binary", "-outform", "DER", "-aes-256-gcm"],
        ...["-recip", certificate],
        ...["-keyopt", "rsa_padding_mode:oaep"],
        ...["-keyopt", "rsa_oaep_md:sha256"],
      ],
      {
        input: bytes,
        env: { PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 30_000,
        maxBuffer: bytes.length + 65_536,
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { readRecipient, sealReceipt };
