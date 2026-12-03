import hashlib
import json
import plistlib
import re
import sys
import zipfile
from pathlib import Path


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
        if app + "embedded.mobileprovision" not in archive.namelist():
            raise ValueError("The physical-device provisioning profile is missing.")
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
    }


if __name__ == "__main__":
    archive_path, metadata_path = map(Path, sys.argv[1:])
    print(json.dumps(verify(archive_path, json.loads(metadata_path.read_text())), indent=2))
