// A versioned S3 bucket on the loopback, in memory: only the two calls the
// Worker's own S3 client makes. As in S3, every write is a new version, and
// Last-Modified is an HTTP date without fractions of a second.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const httpDate = (at) => new Date(at).toUTCString();

export async function startObjectStore({
  now = Date.now,
  lastModified = httpDate,
} = {}) {
  const bucket = "voice-recording";
  const accessKeyId = "synthetic" + randomUUID().replaceAll("-", "");
  const objects = [];
  const server = createServer(async (req, res) => {
    const fail = (status) => res.writeHead(status).end();
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const prefix = `/${bucket}/`;
      if (!url.pathname.startsWith(prefix)) return fail(404);
      if (!req.headers.authorization?.includes(`Credential=${accessKeyId}/`))
        return fail(403);
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      if (req.method === "PUT") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const checksum = createHash("sha256").update(body).digest("base64");
        if (req.headers["x-amz-checksum-sha256"] !== checksum) return fail(400);
        const metadata = Object.fromEntries(
          Object.entries(req.headers).filter(([name]) =>
            name.startsWith("x-amz-meta-"),
          ),
        );
        const versionId = randomUUID();
        objects.push({ key, versionId, body, metadata, storedAt: now() });
        return res.writeHead(200, { "x-amz-version-id": versionId }).end();
      }
      if (req.method !== "GET") return fail(405);
      const versionId = url.searchParams.get("versionId");
      const found = objects.find(
        (object) => object.key === key && object.versionId === versionId,
      );
      if (!found) return fail(404);
      res
        .writeHead(200, {
          ...found.metadata,
          "content-length": found.body.length,
          "last-modified": lastModified(found.storedAt),
          "x-amz-version-id": found.versionId,
        })
        .end(found.body);
    } catch {
      if (!res.headersSent) fail(500);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return {
    objects,
    environment: {
      VOICE_RECORDING_OBJECT_STORE_PROVIDER: "s3-compatible",
      VOICE_RECORDING_S3_BUCKET: bucket,
      VOICE_RECORDING_S3_REGION: "us-central1",
      VOICE_RECORDING_S3_ENDPOINT: endpoint,
      VOICE_RECORDING_S3_FORCE_PATH_STYLE: "true",
      VOICE_RECORDING_S3_ACCESS_KEY_ID: accessKeyId,
      VOICE_RECORDING_S3_SECRET_ACCESS_KEY: randomUUID(),
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
