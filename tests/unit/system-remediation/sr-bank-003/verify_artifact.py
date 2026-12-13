#!/usr/bin/env python3
"""
DRTS Independent Bank Artifact Verification Tool
Verifies artifact actual bytes SHA-256 digest and RSASSA-PKCS1-v1_5 digital signature.
Acceptance Reference: SR-BANK-003 (R14 / C083)
"""

import argparse
import base64
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile

DELIMITER = (
    "--------------------------------------------------------------------------------\n"
    "DIGITAL SIGNATURE & AUDIT MANIFEST\n"
    "--------------------------------------------------------------------------------"
)


def parse_artifact(text: str):
    idx = text.find(DELIMITER)
    if idx == -1:
        raise ValueError("Missing manifest delimiter in artifact")
    payload = text[:idx].rstrip("\r\n")
    manifest_raw = text[idx + len(DELIMITER) :]

    fields = {}
    for line in manifest_raw.splitlines():
        line = line.strip()
        if not line or line.startswith("=") or line.startswith("-"):
            continue
        if ":" in line:
            key, val = line.split(":", 1)
            fields[key.strip()] = val.strip()

    return payload, fields


def read_pdf_manifest(path: str):
    """Only public detached metadata. The trust anchor comes from --public-key."""
    with open(path, encoding="utf-8") as f:
        fields = json.load(f)
    required = {"version", "sha256", "status", "algorithm", "keyId", "signature"}
    if not isinstance(fields, dict) or set(fields) != required:
        raise ValueError("Unexpected PDF signature fields")
    if fields["version"] != "1" or not re.fullmatch(
        r"[0-9a-fA-F]{64}", fields["sha256"] or ""
    ):
        raise ValueError("Invalid PDF signature version or SHA-256")
    if fields["status"] == "UNSIGNED":
        if (
            fields["algorithm"] != "NONE"
            or fields["keyId"] != "NONE"
            or fields["signature"] is not None
        ):
            raise ValueError("Invalid UNSIGNED metadata")
    elif (
        fields["status"] != "SIGNED"
        or fields["algorithm"] != "RSASSA-PKCS1-v1_5-SHA256"
        or fields["keyId"] == "NONE"
        or not re.fullmatch(r"[A-Za-z0-9._:/@-]+", fields["keyId"] or "")
        or not isinstance(fields["signature"], str)
        or not fields["signature"]
    ):
        raise ValueError("Missing or invalid detached PDF signature")
    return fields


def verify_artifact_file(
    artifact_path: str, pubkey_path: str = None, pdf_manifest_path: str = None
) -> bool:
    with open(artifact_path, "rb") as f:
        content = f.read()
    is_pdf = content.startswith(b"%PDF-")
    if is_pdf != (pdf_manifest_path is not None):
        print(
            "[!] INVALID_PDF_MANIFEST: expected PDF bytes and --pdf-manifest together",
            file=sys.stderr,
        )
        return False
    if is_pdf:
        payload_bytes = content
        try:
            fields = read_pdf_manifest(pdf_manifest_path)
        except (OSError, ValueError, TypeError) as exc:
            print(f"[!] INVALID_PDF_MANIFEST: {exc}", file=sys.stderr)
            return False
        expected_hex = fields["sha256"].lower()
        status = fields["status"]
        algorithm = fields["algorithm"]
        signature = fields["signature"]
        key_id = fields["keyId"]
    else:
        # Keep the original text format's universal-newline handling.
        with io.StringIO(content.decode("utf-8"), newline=None) as text:
            payload, manifest = parse_artifact(text.read())
        payload_bytes = payload.encode("utf-8")
        expected_hex = manifest.get("Manifest Hash", "").replace("sha256:", "").strip().lower()
        status = manifest.get("Signature Status", "UNSIGNED")
        algorithm = manifest.get("Signature Algorithm", "NONE")
        signature = manifest.get("Digital Signature", "")
        key_id = manifest.get("Key ID", "NONE")

    # Hash and verify exactly the same bytes, including PDF binary data and EOF.
    actual_hex = hashlib.sha256(payload_bytes).hexdigest().lower()

    hash_match = actual_hex == expected_hex
    print(f"[*] Artifact: {artifact_path}")
    print(f"[*] Payload size: {len(payload_bytes)} bytes")
    print(f"[*] Expected SHA-256: {expected_hex}")
    print(f"[*] Actual SHA-256:   {actual_hex}")
    print(f"[*] SHA-256 Match:    {'PASSED' if hash_match else 'FAILED (TAMPERED)'}")

    if not hash_match:
        print("[!] Content tampering or corruption detected: payload digest mismatch!")
        return False

    print(f"[*] Signature Status: {status}")
    print(f"[*] Algorithm:        {algorithm}")
    print(f"[*] Key ID:           {key_id}")

    if status == "UNSIGNED":
        if is_pdf:
            print("[!] PDF is explicitly UNSIGNED.")
            return False
        if "VALID" in signature or signature.startswith("SIG_"):
            print(f"[!] Defect detected: unsigned artifact contains fake validity marker '{signature}'")
            return False
        print("[+] Artifact SHA-256 verified successfully (Explicitly UNSIGNED).")
        return True

    elif status == "SIGNED":
        if not pubkey_path:
            print("[!] Artifact is SIGNED but no public key was supplied via --public-key.")
            return False

        if not os.path.exists(pubkey_path):
            print(f"[!] Public key file not found: {pubkey_path}")
            return False

        # Verify signature using OpenSSL dgst
        with tempfile.TemporaryDirectory() as tmpdir:
            sig_file = os.path.join(tmpdir, "sig.bin")

            try:
                sig_bytes = base64.b64decode(signature, validate=True)
                if base64.b64encode(sig_bytes).decode("ascii") != signature:
                    raise ValueError("Non-canonical base64 signature")
            except ValueError as e:
                print(f"[!] Failed to base64-decode signature: {e}")
                return False

            with open(sig_file, "wb") as sf:
                sf.write(sig_bytes)

            cmd = [
                "openssl",
                "dgst",
                "-sha256",
                "-verify",
                pubkey_path,
                "-sigopt",
                "rsa_padding_mode:pkcs1",
                "-signature",
                sig_file,
            ]

            proc = subprocess.run(cmd, input=payload_bytes, capture_output=True, timeout=5)
            if proc.returncode == 0 and b"Verified OK" in proc.stdout:
                print("[+] OpenSSL Cryptographic Signature Verification: PASSED (Verified OK)")
                return True
            else:
                print("[!] OpenSSL Signature Verification: FAILED")
                return False
    else:
        print(f"[!] Unrecognized Signature Status: {status}")
        return False


def main():
    parser = argparse.ArgumentParser(description="DRTS Independent Bank Artifact Verifier")
    parser.add_argument("artifact", help="Path to text artifact or original PDF")
    parser.add_argument("--pdf-manifest", help="Path to detached v1 PDF signature JSON")
    parser.add_argument("--public-key", dest="pubkey", help="Path to RSA public key (.pem)")
    args = parser.parse_args()

    success = verify_artifact_file(args.artifact, args.pubkey, args.pdf_manifest)
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
