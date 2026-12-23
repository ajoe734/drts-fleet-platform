"""Use the pinned PBX's ARI and ExternalMedia as a deterministic test peer."""

import asyncio
import base64
import http.client
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import quote, urlencode
from uuid import uuid4

from websockets.asyncio.client import connect

from audio import (
    FIRST_HZ, RETURN_HZ, SAMPLES, frames, has_tone, pcm_to_ulaw, sha256, tone,
    ulaw_to_pcm, verify_ingress, write_wav,
)

APP = "media-spike"
HTTP_PORT = 18088
WS_BASE = f"ws://127.0.0.1:{HTTP_PORT}"
RETURN_AUDIO = pcm_to_ulaw(tone(RETURN_HZ)) * 80
REMOVAL_SECONDS = 1


def request(auth, method, path, *, allow_missing=False, **query):
    connection = http.client.HTTPConnection("127.0.0.1", HTTP_PORT, timeout=2)
    try:
        if query:
            path += "?" + urlencode(query)
        connection.request(method, "/ari/" + path, headers=auth)
        response = connection.getresponse()
        body = response.read()
        if allow_missing and response.status == 404:
            return None
        if not 200 <= response.status < 300:
            raise ValueError(f"ARI {method} returned {response.status}")
        return json.loads(body) if body else None
    finally:
        connection.close()


async def remove(auth, path):
    """Delete one PBX resource and wait until it is gone.

    Asterisk answers the DELETE of a bridge first. Its bridge manager thread removes the bridge
    a moment later, so the resource may still be there right after the answer.
    """
    request(auth, "DELETE", path, allow_missing=True)
    deadline = time.monotonic() + REMOVAL_SECONDS
    while request(auth, "GET", path, allow_missing=True) is not None:
        if time.monotonic() >= deadline:
            raise ValueError(f"{path} was not removed")
        await asyncio.sleep(0.02)


async def channel_event(events, kind, condition):
    while True:
        event = json.loads(await events.recv())
        if event["type"] == kind and condition(event):
            return event["channel"]


async def collect_media(socket, captured, suppress_return):
    first_markers = 0
    async for message in socket:
        if not isinstance(message, bytes):
            continue
        if len(message) % SAMPLES:
            raise ValueError("incomplete ExternalMedia frame")
        for payload in frames(message, SAMPLES):
            pcm = ulaw_to_pcm(payload)
            captured.append(pcm)
            if first_markers < 3 and has_tone(pcm, FIRST_HZ):
                first_markers += 1
                if first_markers == 3 and not suppress_return:
                    await socket.send(RETURN_AUDIO)


async def bridge_call(events, auth, caller_id, media_id, bridge_id, captured, suppress_return):
    def api(method, path, **query):
        return request(auth, method, path, **query)

    api("POST", "bridges", bridgeId=bridge_id, type="mixing,proxy_media")
    api(
        "POST", "channels/externalMedia", channelId=media_id, app=APP,
        external_host="INCOMING", connection_type="server", transport="websocket",
        encapsulation="none", format="ulaw", transport_data="f(json)",
    )
    variable = api("GET", f"channels/{media_id}/variable", variable="MEDIA_WEBSOCKET_CONNECTION_ID")
    connection_id = variable["value"]
    if not re.fullmatch(r"[a-fA-F0-9-]{36}", connection_id):
        raise ValueError("unexpected ExternalMedia connection identifier")
    async with connect(f"{WS_BASE}/media/{connection_id}", subprotocols=["media"], proxy=None) as media:
        start = json.loads(await media.recv())
        if (
            start.get("event") != "MEDIA_START" or start.get("channel_id") != media_id
            or start.get("format") != "ulaw" or start.get("optimal_frame_size") != SAMPLES
            or start.get("ptime") != 20
        ):
            raise ValueError("unexpected MEDIA_START profile")
        await channel_event(events, "StasisStart", lambda event: event["channel"]["id"] == media_id)
        api("POST", f"bridges/{bridge_id}/addChannel", channel=f"{caller_id},{media_id}")
        api("POST", f"channels/{quote(caller_id, safe='')}/answer")
        receiver = asyncio.create_task(collect_media(media, captured, suppress_return))
        hangup = asyncio.create_task(
            channel_event(events, "StasisEnd", lambda event: event["channel"]["id"] == caller_id)
        )
        try:
            done, _ = await asyncio.wait((receiver, hangup), return_when=asyncio.FIRST_COMPLETED)
            if receiver in done:
                receiver.result()
                raise ValueError("ExternalMedia closed before caller left Stasis")
            hangup.result()
        finally:
            for task in (receiver, hangup):
                task.cancel()
            await asyncio.gather(receiver, hangup, return_exceptions=True)


async def run(directory, suppress_return):
    password = os.environ["VOICE_SPIKE_ARI_PASSWORD"]
    credentials = base64.b64encode(f"media-spike:{password}".encode()).decode()
    auth = {"Authorization": f"Basic {credentials}"}
    captured = []
    caller_id = None
    media_id, bridge_id = (str(uuid4()) for _ in range(2))
    async with connect(f"{WS_BASE}/ari/events?app={APP}", additional_headers=auth, proxy=None) as events:
        try:
            async with asyncio.timeout(22):
                while request(auth, "GET", f"applications/{APP}", allow_missing=True) is None:
                    await asyncio.sleep(0.05)
                (directory / "peer.ready").touch(exist_ok=False)
                caller = await channel_event(
                    events, "StasisStart",
                    lambda event: event.get("args") == ["caller"] and event["channel"]["name"].startswith("PJSIP/"),
                )
                caller_id = caller["id"]
                await bridge_call(events, auth, caller_id, media_id, bridge_id, captured, suppress_return)
        finally:
            cleanup = [f"channels/{media_id}", f"bridges/{bridge_id}"]
            if caller_id is not None:
                cleanup.insert(0, f"channels/{quote(caller_id, safe='')}")
            errors = []
            for path in cleanup:
                try:
                    await remove(auth, path)
                except (OSError, ValueError, http.client.HTTPException):
                    errors.append(path.split("/")[0])
            if errors:
                raise ValueError("ARI cleanup failed for " + ", ".join(errors))
    pcm = b"".join(captured)
    verify_ingress(pcm, suppress_return=suppress_return)
    write_wav(directory / "pbx-ingress.wav", pcm)
    with (directory / "peer.json").open("x") as result:
        json.dump({
            "pbx_channel_sha256": sha256(caller_id.encode()),
            "bridge_sha256": sha256(bridge_id.encode()),
            "external_media_sha256": sha256(media_id.encode()),
            "cleanup": "verified",
        }, result)


if __name__ == "__main__":
    try:
        asyncio.run(run(Path(sys.argv[1]), sys.argv[2:] == ["--no-return"]))
    except ValueError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit("PBX peer failed: " + type(error).__name__)
