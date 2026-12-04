import hashlib
import json
import plistlib
import re
import struct
import subprocess
import sys
import zipfile
from pathlib import Path


def signed_entitlements(executable):
    if executable[:4] == b"\xca\xfe\xba\xbe":
        count = struct.unpack_from(">I", executable, 4)[0]
        for index in range(count):
            cpu, _, offset, size, _ = struct.unpack_from(">IIIII", executable, 8 + index * 20)
            if cpu == 0x0100000C:
                executable = executable[offset : offset + size]
                break
    if executable[:4] != b"\xcf\xfa\xed\xfe":
        raise ValueError("Expected an arm64 Mach-O executable.")

    position = 32
    for _ in range(struct.unpack_from("<I", executable, 16)[0]):
        command, size = struct.unpack_from("<II", executable, position)
        if command == 0x1D:
            offset, length = struct.unpack_from("<II", executable, position + 8)
            signature = executable[offset : offset + length]
            if struct.unpack_from(">I", signature)[0] != 0xFADE0CC0:
                raise ValueError("The Mach-O signature does not contain a superblob.")
            entries = struct.unpack_from(">I", signature, 8)[0]
            for index in range(entries):
                slot, location = struct.unpack_from(">II", signature, 12 + index * 8)
                if slot == 5:
                    magic, length = struct.unpack_from(">II", signature, location)
                    if magic != 0xFADE7171:
                        raise ValueError("The entitlements slot is invalid.")
                    return plistlib.loads(signature[location + 8 : location + length])
            break
        position += size
    raise ValueError("The executable has no signed XML entitlements.")


def verify(path, build):
    with zipfile.ZipFile(path) as archive:
        plists = [
            name
            for name in archive.namelist()
            if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", name)
        ]
        if len(plists) != 1:
            raise ValueError("Expected a single iPhone app in the archive.")
        info = plistlib.loads(archive.read(plists[0]))
        if info["CFBundleIdentifier"] != "com.cctechsupport.drts.passenger":
            raise ValueError("Unexpected iPhone app identifier.")
        if str(info["CFBundleVersion"]) != str(build["appBuildVersion"]):
            raise ValueError("The archive version differs from the EAS build.")
        if info["CFBundleShortVersionString"] != build["appVersion"]:
            raise ValueError("The archive app version differs from the EAS build.")
        schemes = [
            value
            for row in info.get("CFBundleURLTypes", [])
            for value in row.get("CFBundleURLSchemes", [])
        ]
        if "drtspassenger" not in schemes:
            raise ValueError("The native callback scheme is absent from Info.plist.")
        app = plists[0].removesuffix("Info.plist")
        profile = subprocess.run(
            ["openssl", "cms", "-verify", "-inform", "DER", "-noverify"],
            input=archive.read(app + "embedded.mobileprovision"),
            capture_output=True,
            check=True,
            timeout=30,
        )
        permitted = plistlib.loads(profile.stdout)["Entitlements"]
        signed = signed_entitlements(archive.read(app + info["CFBundleExecutable"]))
        app_id = signed.get("application-identifier", "")
        allowed_id = permitted["application-identifier"]
        if not app_id.endswith("." + info["CFBundleIdentifier"]) or not (
            app_id == allowed_id or (allowed_id.endswith("*") and app_id.startswith(allowed_id[:-1]))
        ):
            raise ValueError("The signed application identifier does not match provisioning.")
        if any(
            not any(group == allowed or (allowed.endswith("*") and group.startswith(allowed[:-1]))
                    for allowed in permitted.get("keychain-access-groups", []))
            for group in signed.get("keychain-access-groups", [])
        ):
            raise ValueError("An executable Keychain access group is outside the provisioning profile.")
        bundle = archive.read(app + "main.jsbundle")
        for value in (
            b"https://drts-dev-api-r6ykdme3wa-uc.a.run.app",
            b"drtspassenger://oauth/callback",
        ):
            if value not in bundle:
                raise ValueError("An approved connection value is absent from the JS bundle.")
        for name in (
            b"EXPO_PUBLIC_PASSENGER_MODE",
            b"EXPO_PUBLIC_PASSENGER_API_BASE_URL",
            b"EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI",
        ):
            if name in bundle:
                raise ValueError(f"{name.decode()} was not inlined into the JS bundle.")

    with path.open("rb") as stream:
        archive_sha = hashlib.file_digest(stream, "sha256").hexdigest()
    return {
        "appVersion": build["appVersion"],
        "buildNumber": str(build["appBuildVersion"]),
        "source": build["gitCommitHash"],
        "bundleId": info["CFBundleIdentifier"],
        "archiveSha256": archive_sha,
        "javascriptBundleSha256": hashlib.sha256(bundle).hexdigest(),
        "archiveBytes": path.stat().st_size,
        "configuredConnectionEmbedded": True,
        "appIdentityMatchesProvisioning": True,
    }


if __name__ == "__main__":
    archive_path, metadata_path = map(Path, sys.argv[1:])
    print(json.dumps(verify(archive_path, json.loads(metadata_path.read_text())), indent=2))
