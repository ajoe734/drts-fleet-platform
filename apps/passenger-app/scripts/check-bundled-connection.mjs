import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gunzipSync, inflateRawSync } from "node:zlib";
import easConfig from "../eas.json" with { type: "json" };

export const PARENT_TASK_ID =
  "PAX-NATIVE-PRODUCTION-CONNECTION-READBACK-20261123";
export const EXPECTED_CONNECTION_SCHEMA_VERSION = 1;
export const RECEIPT_SCHEMA_VERSION = 1;
export const SUPPORTED_HERMES_BYTECODE_VERSION = 96;

const HERMES_MAGIC = Buffer.from([
  0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f,
]);
const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
const MAX_TAR_BYTES = 256 * 1024 * 1024;
const MAX_EVAL_STEPS = 4000;
const MAX_EVAL_DEPTH = 8;
const PAYMENT_RETURN_URI = "drtspassenger://payment-methods/return";
const SUPPORTED_CALLBACK_CANDIDATES = [
  "drtspassenger://auth",
  "drtspassenger://auth/callback",
  "drtspassenger://oauth",
  "drtspassenger://oauth/callback",
];
const SUPPORTED_STRING_METHODS = new Set([
  "trim",
  "split",
  "replace",
  "replaceAll",
  "slice",
  "substring",
  "startsWith",
  "endsWith",
  "includes",
  "toLowerCase",
  "toUpperCase",
  "concat",
]);
const SUPPORTED_URL_PROPS = new Set([
  "protocol",
  "href",
  "origin",
  "hostname",
  "pathname",
  "search",
  "hash",
]);

const IOS_IPA_BUNDLE_RE = /^Payload\/[^/]+\.app\/main\.jsbundle$/;
const IOS_SIM_BUNDLE_RE = /^[^/]+\.app\/main\.jsbundle$/;
const ANDROID_BUNDLE_RE =
  /^(?:assets\/index\.android\.bundle|base\/assets\/index\.android\.bundle)$/;

const HBC_V96_OP_LEN = [
  1,
  10,
  14,
  2,
  3,
  8,
  10,
  4,
  3,
  9,
  3,
  3,
  3,
  3,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  4,
  3,
  3,
  4,
  4,
  3,
  4,
  5,
  4,
  5,
  4,
  5,
  2,
  2,
  2,
  7,
  5,
  5,
  5,
  6,
  8,
  6,
  8,
  6,
  8,
  6,
  8,
  4,
  5,
  7,
  5,
  7,
  4,
  7,
  5,
  5,
  7,
  4,
  4,
  4,
  6,
  5,
  6,
  4,
  4,
  4,
  5,
  5,
  6,
  7,
  7,
  7,
  7,
  4,
  7,
  3,
  2,
  2,
  4,
  2,
  3,
  1,
  1,
  3,
  5,
  7,
  5,
  7,
  5,
  7,
  4,
  4,
  3,
  6,
  3,
  6,
  10,
  4,
  6,
  4,
  6,
  2,
  2,
  2,
  2,
  2,
  2,
  3,
  2,
  3,
  3,
  3,
  3,
  4,
  3,
  2,
  14,
  18,
  1,
  3,
  1,
  5,
  7,
  3,
  4,
  3,
  2,
  5,
  3,
  6,
  3,
  6,
  3,
  6,
  2,
  5,
  ...Array.from({ length: 20 }, () => [4, 7]).flat(),
];

// Opcodes that do NOT write their first operand as a destination register.
const NON_DST_OPCODES = new Set([
  0x00, // Unreachable
  0x2a,
  0x2b,
  0x2c,
  0x2d, // StoreToEnvironment*
  0x34,
  0x35, // DeclareGlobalVar, ThrowIfHasRestrictedGlobalProperty
  0x3b,
  0x3c,
  0x3d,
  0x3e, // PutById*, TryPutById*
  0x3f,
  0x40,
  0x41,
  0x42,
  0x43, // PutNewOwn*ById*
  0x44,
  0x45,
  0x46, // PutOwnByIndex*, PutOwnByVal
  0x4a,
  0x4c, // PutByVal, PutOwnGetterSetterByVal
  0x5c,
  0x5f, // Ret, Throw
  0x61,
  0x62,
  0x63, // Debugger, AsyncBreakCheck, ProfilePoint
  0x85,
  0x86,
  0x88,
  0x8d, // SwitchImm, StartGenerator, CompleteGenerator, IteratorClose
  0x8e,
  0x8f,
  0x90,
  0x91,
  0x92,
  0x93,
  0x94,
  0x95,
  0x96,
  0x97, // Jmp*, SaveGenerator*
  ...Array.from({ length: 40 }, (_, i) => 0x98 + i), // JLess..JStrictNotEqualLong
]);

/** Keep in step with isApiBaseUrl in lib/config.ts and scripts/check-build-connection.mjs. */
export function isApiBaseUrl(value) {
  if (typeof value !== "string") return false;
  if (!/^https:\/\/[^\s\\/?#@]+(?:\/[^\s\\?#]*)?$/i.test(value)) return false;
  if (!URL.canParse(value)) return false;
  return new URL(value).protocol === "https:";
}

/** Keep in step with isSupportedNativePassengerOAuthCallbackUri in oauth-provider.config.ts. */
export function isSupportedCallbackUri(value) {
  if (typeof value !== "string") return false;
  return /^drtspassenger:\/\/(?:auth|oauth)(?:\/callback)?$/.test(value);
}

export function resolveProfileExpectedMode(profile) {
  const { build } = easConfig;
  const settings = build[profile];
  return (
    settings?.env?.EXPO_PUBLIC_PASSENGER_MODE ??
    build[settings?.extends]?.env?.EXPO_PUBLIC_PASSENGER_MODE ??
    null
  );
}

export function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Mirrors readNativePassengerBootstrapConfig in apps/passenger-app/lib/config.ts. */
export function evaluatePassengerBootstrapConfig(rawEnv) {
  if (rawEnv.mode === "demo") return { ok: true, config: { mode: "demo" } };
  if (rawEnv.mode !== "configured") {
    return { ok: false, errorCode: "passenger_mode_unconfigured" };
  }
  const baseUrl =
    typeof rawEnv.apiBaseUrl === "string" ? rawEnv.apiBaseUrl.trim() : "";
  const callbackUri =
    typeof rawEnv.callbackUri === "string" ? rawEnv.callbackUri.trim() : "";
  if (!baseUrl || !callbackUri || !isApiBaseUrl(baseUrl)) {
    return { ok: false, errorCode: "passenger_connection_unconfigured" };
  }
  return {
    ok: true,
    config: { mode: "configured", baseUrl, callbackUri },
  };
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, filePath);
}

/**
 * Captures SHA-256 digests of the validated build-time public connection values.
 * Never persists or throws raw API URLs, callbacks, or environment values.
 */
export function captureExpectedConnection({
  profile,
  env = process.env,
  outputPath,
}) {
  const expectedMode = resolveProfileExpectedMode(profile);
  if (!expectedMode || env.EXPO_PUBLIC_PASSENGER_MODE !== expectedMode) {
    throw new Error(
      `EXPO_PUBLIC_PASSENGER_MODE does not match the ${profile} build profile.`,
    );
  }
  let record;
  if (expectedMode === "configured") {
    const apiBaseUrl = env.EXPO_PUBLIC_PASSENGER_API_BASE_URL?.trim();
    const callbackUri = env.EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI?.trim();
    if (!apiBaseUrl || !callbackUri) {
      throw new Error(
        "Missing Passenger App build configuration required for expected connection capture.",
      );
    }
    if (!isApiBaseUrl(apiBaseUrl)) {
      throw new Error(
        "Invalid Passenger App build configuration: EXPO_PUBLIC_PASSENGER_API_BASE_URL must be an absolute https:// URL without credentials, query or fragment.",
      );
    }
    if (!isSupportedCallbackUri(callbackUri)) {
      throw new Error(
        "Invalid Passenger App build configuration: EXPO_PUBLIC_PASSENGER_OAUTH_CALLBACK_URI is not a login callback that the App supports.",
      );
    }
    record = {
      schemaVersion: EXPECTED_CONNECTION_SCHEMA_VERSION,
      buildProfile: profile,
      mode: "configured",
      apiBaseUrlSha256: sha256Text(apiBaseUrl),
      callbackUriSha256: sha256Text(callbackUri),
    };
  } else {
    record = {
      schemaVersion: EXPECTED_CONNECTION_SCHEMA_VERSION,
      buildProfile: profile,
      mode: "demo",
      apiBaseUrlSha256: null,
      callbackUriSha256: null,
    };
  }
  if (outputPath) writeJsonAtomic(outputPath, record);
  return record;
}

function isValidSha256Hex(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isValidCommitSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value.trim());
}

function normalizeExpectedRecord(expected, profile) {
  if (expected == null) {
    const profileMode = resolveProfileExpectedMode(profile);
    if (profileMode === "demo") {
      return {
        ok: true,
        expected: {
          schemaVersion: EXPECTED_CONNECTION_SCHEMA_VERSION,
          buildProfile: profile,
          mode: "demo",
          apiBaseUrlSha256: null,
          callbackUriSha256: null,
        },
      };
    }
    return { ok: false, reason: "expected_connection_missing" };
  }
  if (typeof expected !== "object" || expected.schemaVersion !== 1) {
    return { ok: false, reason: "expected_connection_invalid" };
  }
  if (expected.buildProfile && expected.buildProfile !== profile) {
    return { ok: false, reason: "expected_connection_profile_mismatch" };
  }
  if (expected.mode === "demo") {
    return {
      ok: true,
      expected: {
        schemaVersion: 1,
        buildProfile: profile,
        mode: "demo",
        apiBaseUrlSha256: null,
        callbackUriSha256: null,
      },
    };
  }
  if (expected.mode !== "configured") {
    return { ok: false, reason: "expected_connection_invalid" };
  }
  if (
    !isValidSha256Hex(expected.apiBaseUrlSha256) ||
    !isValidSha256Hex(expected.callbackUriSha256)
  ) {
    return { ok: false, reason: "expected_connection_invalid" };
  }
  return {
    ok: true,
    expected: {
      schemaVersion: 1,
      buildProfile: profile,
      mode: "configured",
      apiBaseUrlSha256: expected.apiBaseUrlSha256,
      callbackUriSha256: expected.callbackUriSha256,
    },
  };
}

// ============================================================================
// Pure-Node Archive Extraction (ZIP for .ipa/.apk/.aab, TAR.GZ for iOS sim)
// ============================================================================

function normalizeArchiveEntryPath(rawPath) {
  const unified = rawPath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!unified || unified.startsWith("/")) return null;
  const parts = unified.split("/");
  if (parts.some((segment) => segment === "..")) return null;
  return unified;
}

function readZip64ExtraFields(
  extra,
  compressedSize,
  uncompressedSize,
  localHeaderOffset,
) {
  let pos = 0;
  let comp = compressedSize;
  let uncomp = uncompressedSize;
  let offset = localHeaderOffset;
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos);
    const dataSize = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extra.length) break;
    if (headerId === 0x0001) {
      let fpos = pos;
      if (uncomp === 0xffffffff) {
        if (fpos + 8 > pos + dataSize) throw new Error("corrupt_zip64");
        uncomp = Number(extra.readBigUInt64LE(fpos));
        fpos += 8;
      }
      if (comp === 0xffffffff) {
        if (fpos + 8 > pos + dataSize) throw new Error("corrupt_zip64");
        comp = Number(extra.readBigUInt64LE(fpos));
        fpos += 8;
      }
      if (offset === 0xffffffff) {
        if (fpos + 8 > pos + dataSize) throw new Error("corrupt_zip64");
        offset = Number(extra.readBigUInt64LE(fpos));
      }
    }
    pos += dataSize;
  }
  return {
    compressedSize: comp,
    uncompressedSize: uncomp,
    localHeaderOffset: offset,
  };
}

function extractFromZip(artifactBuffer, entryPattern) {
  try {
    if (artifactBuffer.length < 22) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }
    const minOffset = Math.max(0, artifactBuffer.length - 65557);
    let eocdOffset = -1;
    for (let i = artifactBuffer.length - 22; i >= minOffset; i -= 1) {
      if (artifactBuffer.readUInt32LE(i) === 0x06054b50) {
        const commentLen = artifactBuffer.readUInt16LE(i + 20);
        if (i + 22 + commentLen === artifactBuffer.length) {
          eocdOffset = i;
          break;
        }
      }
    }
    if (eocdOffset === -1) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }

    let entryCount = artifactBuffer.readUInt16LE(eocdOffset + 10);
    let cdOffset = artifactBuffer.readUInt32LE(eocdOffset + 16);
    if (entryCount === 0xffff || cdOffset === 0xffffffff) {
      const locatorOffset = eocdOffset - 20;
      if (
        locatorOffset < 0 ||
        artifactBuffer.readUInt32LE(locatorOffset) !== 0x07064b50
      ) {
        return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
      }
      const zip64EocdOffset = Number(
        artifactBuffer.readBigUInt64LE(locatorOffset + 8),
      );
      if (
        !Number.isSafeInteger(zip64EocdOffset) ||
        zip64EocdOffset < 0 ||
        zip64EocdOffset + 56 > artifactBuffer.length ||
        artifactBuffer.readUInt32LE(zip64EocdOffset) !== 0x06064b50
      ) {
        return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
      }
      entryCount = Number(artifactBuffer.readBigUInt64LE(zip64EocdOffset + 32));
      cdOffset = Number(artifactBuffer.readBigUInt64LE(zip64EocdOffset + 48));
    }

    if (
      !Number.isSafeInteger(entryCount) ||
      !Number.isSafeInteger(cdOffset) ||
      cdOffset < 0 ||
      cdOffset > artifactBuffer.length
    ) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }

    const matches = [];
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i += 1) {
      if (
        pos + 46 > artifactBuffer.length ||
        artifactBuffer.readUInt32LE(pos) !== 0x02014b50
      ) {
        return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
      }
      const method = artifactBuffer.readUInt16LE(pos + 10);
      let compressedSize = artifactBuffer.readUInt32LE(pos + 20);
      let uncompressedSize = artifactBuffer.readUInt32LE(pos + 24);
      const nameLen = artifactBuffer.readUInt16LE(pos + 28);
      const extraLen = artifactBuffer.readUInt16LE(pos + 30);
      const commentLen = artifactBuffer.readUInt16LE(pos + 32);
      let localHeaderOffset = artifactBuffer.readUInt32LE(pos + 42);
      const nameEnd = pos + 46 + nameLen;
      const extraEnd = nameEnd + extraLen;
      const nextPos = extraEnd + commentLen;
      if (nextPos > artifactBuffer.length) {
        return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
      }
      const rawName = artifactBuffer
        .subarray(pos + 46, nameEnd)
        .toString("utf8");
      const extra = artifactBuffer.subarray(nameEnd, extraEnd);
      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        ({ compressedSize, uncompressedSize, localHeaderOffset } =
          readZip64ExtraFields(
            extra,
            compressedSize,
            uncompressedSize,
            localHeaderOffset,
          ));
      }
      pos = nextPos;
      if (rawName.endsWith("/")) continue;
      const normalized = normalizeArchiveEntryPath(rawName);
      if (!normalized) continue;
      if (entryPattern.test(normalized)) {
        matches.push({
          entryPath: normalized,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
      }
    }

    if (matches.length === 0) {
      return {
        ok: false,
        archiveFormat: "zip",
        reason: "bundle_entry_missing",
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        archiveFormat: "zip",
        reason: "duplicate_bundle_candidates",
      };
    }

    const target = matches[0];
    if (
      !Number.isSafeInteger(target.localHeaderOffset) ||
      target.localHeaderOffset < 0 ||
      target.localHeaderOffset + 30 > artifactBuffer.length ||
      artifactBuffer.readUInt32LE(target.localHeaderOffset) !== 0x04034b50
    ) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }
    const localNameLen = artifactBuffer.readUInt16LE(
      target.localHeaderOffset + 26,
    );
    const localExtraLen = artifactBuffer.readUInt16LE(
      target.localHeaderOffset + 28,
    );
    const dataStart =
      target.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + target.compressedSize;
    if (dataStart < 0 || dataEnd > artifactBuffer.length) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }
    const compressed = artifactBuffer.subarray(dataStart, dataEnd);
    let data;
    if (target.method === 0) {
      data = Buffer.from(compressed);
    } else if (target.method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: MAX_BUNDLE_BYTES });
    } else {
      return {
        ok: false,
        archiveFormat: "zip",
        reason: "unsupported_archive_compression",
      };
    }
    if (
      target.uncompressedSize > 0 &&
      data.length !== target.uncompressedSize
    ) {
      return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
    }
    return {
      ok: true,
      archiveFormat: "zip",
      entryPath: target.entryPath,
      bundleBuffer: data,
    };
  } catch {
    return { ok: false, archiveFormat: "zip", reason: "corrupt_archive" };
  }
}

function readTarString(block, start, end) {
  const slice = block.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8").trim();
}

function readTarOctal(block, start, end) {
  const text = readTarString(block, start, end);
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("invalid_tar_number");
  return Number.parseInt(text, 8);
}

function verifyTarChecksum(block) {
  const stored = readTarOctal(block, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : block[i];
  }
  return sum === stored;
}

function parsePaxPath(content) {
  let pos = 0;
  let pathValue = null;
  while (pos < content.length) {
    const spaceIdx = content.indexOf(0x20, pos);
    if (spaceIdx === -1) break;
    const lenText = content.subarray(pos, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lenText)) break;
    const recordLen = Number.parseInt(lenText, 10);
    if (recordLen <= 0 || pos + recordLen > content.length) break;
    const record = content
      .subarray(spaceIdx + 1, pos + recordLen)
      .toString("utf8")
      .replace(/\n$/, "");
    if (record.startsWith("path=")) {
      pathValue = record.slice("path=".length);
    }
    pos += recordLen;
  }
  return pathValue;
}

function extractFromTarGz(artifactBuffer, entryPattern) {
  let tarBuffer;
  try {
    tarBuffer = gunzipSync(artifactBuffer, { maxOutputLength: MAX_TAR_BYTES });
  } catch {
    return { ok: false, archiveFormat: "tar.gz", reason: "corrupt_archive" };
  }
  try {
    const matches = [];
    let pos = 0;
    let paxPath = null;
    let gnuLongPath = null;
    while (pos + 512 <= tarBuffer.length) {
      const header = tarBuffer.subarray(pos, pos + 512);
      if (header.every((byte) => byte === 0)) break;
      if (!verifyTarChecksum(header)) {
        return {
          ok: false,
          archiveFormat: "tar.gz",
          reason: "corrupt_archive",
        };
      }
      const name = readTarString(header, 0, 100);
      const prefix = readTarString(header, 345, 500);
      const size = readTarOctal(header, 124, 136);
      const typeFlag =
        header[156] === 0 ? "0" : String.fromCharCode(header[156]);
      const dataStart = pos + 512;
      const dataEnd = dataStart + size;
      const nextPos = dataStart + Math.ceil(size / 512) * 512;
      if (dataEnd > tarBuffer.length || nextPos > tarBuffer.length) {
        return {
          ok: false,
          archiveFormat: "tar.gz",
          reason: "corrupt_archive",
        };
      }
      if (typeFlag === "x") {
        paxPath = parsePaxPath(tarBuffer.subarray(dataStart, dataEnd));
      } else if (typeFlag === "L") {
        const rawLong = tarBuffer.subarray(dataStart, dataEnd);
        const nul = rawLong.indexOf(0);
        gnuLongPath = (
          nul === -1 ? rawLong : rawLong.subarray(0, nul)
        ).toString("utf8");
      } else if (typeFlag === "0") {
        const fullName =
          paxPath ?? gnuLongPath ?? (prefix ? `${prefix}/${name}` : name);
        paxPath = null;
        gnuLongPath = null;
        const normalized = normalizeArchiveEntryPath(fullName);
        if (normalized && entryPattern.test(normalized)) {
          matches.push({
            entryPath: normalized,
            bundleBuffer: Buffer.from(tarBuffer.subarray(dataStart, dataEnd)),
          });
        }
      } else {
        paxPath = null;
        gnuLongPath = null;
      }
      pos = nextPos;
    }

    if (matches.length === 0) {
      return {
        ok: false,
        archiveFormat: "tar.gz",
        reason: "bundle_entry_missing",
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        archiveFormat: "tar.gz",
        reason: "duplicate_bundle_candidates",
      };
    }
    return {
      ok: true,
      archiveFormat: "tar.gz",
      entryPath: matches[0].entryPath,
      bundleBuffer: matches[0].bundleBuffer,
    };
  } catch {
    return { ok: false, archiveFormat: "tar.gz", reason: "corrupt_archive" };
  }
}

export function extractPlatformBundle(artifactBuffer, platform) {
  if (platform !== "ios" && platform !== "android") {
    return {
      ok: false,
      archiveFormat: null,
      reason: "unsupported_platform",
    };
  }
  if (!Buffer.isBuffer(artifactBuffer) || artifactBuffer.length < 2) {
    return {
      ok: false,
      archiveFormat: null,
      reason: "unsupported_archive_format",
    };
  }
  const b0 = artifactBuffer[0];
  const b1 = artifactBuffer[1];
  if (b0 === 0x50 && b1 === 0x4b) {
    return extractFromZip(
      artifactBuffer,
      platform === "ios" ? IOS_IPA_BUNDLE_RE : ANDROID_BUNDLE_RE,
    );
  }
  if (b0 === 0x1f && b1 === 0x8b) {
    if (platform !== "ios") {
      return {
        ok: false,
        archiveFormat: "tar.gz",
        reason: "unsupported_archive_format",
      };
    }
    return extractFromTarGz(artifactBuffer, IOS_SIM_BUNDLE_RE);
  }
  return {
    ok: false,
    archiveFormat: null,
    reason: "unsupported_archive_format",
  };
}

// ============================================================================
// Pure-Node Hermes Bytecode v96 Parser & Symbolic Config Evaluator
// ============================================================================

function align4(value) {
  return (value + 3) & ~3;
}

function decodeSerializedBuffer(buffer, startOffset, count, strings) {
  const out = [];
  let pos = startOffset;
  if (pos < 0 || pos > buffer.length) {
    throw new Error("serialized_buffer_oob");
  }
  while (out.length < count) {
    if (pos >= buffer.length) throw new Error("serialized_buffer_oob");
    const first = buffer[pos++];
    const tag = first & 0x70;
    let len = first & 0x0f;
    if ((first & 0x80) !== 0) {
      if (pos >= buffer.length) throw new Error("serialized_buffer_oob");
      len = (len << 8) | buffer[pos++];
    }
    for (let i = 0; i < len && out.length < count; i += 1) {
      switch (tag) {
        case 0x00:
          out.push({ kind: "null" });
          break;
        case 0x10:
          out.push({ kind: "boolean", value: true });
          break;
        case 0x20:
          out.push({ kind: "boolean", value: false });
          break;
        case 0x30:
          if (pos + 8 > buffer.length) throw new Error("serialized_buffer_oob");
          out.push({ kind: "number", value: buffer.readDoubleLE(pos) });
          pos += 8;
          break;
        case 0x40: {
          if (pos + 4 > buffer.length) throw new Error("serialized_buffer_oob");
          const strId = buffer.readUInt32LE(pos);
          pos += 4;
          if (strId >= strings.length) throw new Error("string_id_oob");
          out.push({ kind: "string", value: strings[strId] });
          break;
        }
        case 0x50: {
          if (pos + 2 > buffer.length) throw new Error("serialized_buffer_oob");
          const strId = buffer.readUInt16LE(pos);
          pos += 2;
          if (strId >= strings.length) throw new Error("string_id_oob");
          out.push({ kind: "string", value: strings[strId] });
          break;
        }
        case 0x60: {
          if (pos + 1 > buffer.length) throw new Error("serialized_buffer_oob");
          const strId = buffer[pos++];
          if (strId >= strings.length) throw new Error("string_id_oob");
          out.push({ kind: "string", value: strings[strId] });
          break;
        }
        case 0x70:
          if (pos + 4 > buffer.length) throw new Error("serialized_buffer_oob");
          out.push({ kind: "number", value: buffer.readInt32LE(pos) });
          pos += 4;
          break;
        default:
          throw new Error("serialized_buffer_unknown_tag");
      }
    }
  }
  return out;
}

function parseHbcV96(buf) {
  if (buf.length < 128) throw new Error("hbc_truncated");
  const fileLength = buf.readUInt32LE(32);
  if (fileLength < 128 || fileLength > buf.length) {
    throw new Error("hbc_length_mismatch");
  }
  const functionCount = buf.readUInt32LE(40);
  const stringKindCount = buf.readUInt32LE(44);
  const identifierCount = buf.readUInt32LE(48);
  const stringCount = buf.readUInt32LE(52);
  const overflowStringCount = buf.readUInt32LE(56);
  const stringStorageSize = buf.readUInt32LE(60);
  const arrayBufferSize = buf.readUInt32LE(80);
  const objKeyBufferSize = buf.readUInt32LE(84);
  const objValueBufferSize = buf.readUInt32LE(88);

  const ensureBounds = (offset, size) => {
    if (offset < 0 || size < 0 || offset + size > fileLength) {
      throw new Error("hbc_section_oob");
    }
  };

  let off = 128;
  ensureBounds(off, functionCount * 16);
  const functions = [];
  for (let i = 0; i < functionCount; i += 1) {
    const w0 = buf.readUInt32LE(off);
    const w1 = buf.readUInt32LE(off + 4);
    const w2 = buf.readUInt32LE(off + 8);
    const w3 = buf.readUInt32LE(off + 12);
    off += 16;
    const flags = (w3 >>> 24) & 0xff;
    let bytecodeOffset;
    let bytecodeSize;
    let functionNameId;
    let infoOffset;
    let frameSize;
    let hasExceptionHandler;
    if ((flags & 0x20) !== 0) {
      const largeOff = (((w2 & 0x1ffffff) << 16) | (w0 & 0xffff)) >>> 0;
      ensureBounds(largeOff, 32);
      bytecodeOffset = buf.readUInt32LE(largeOff);
      bytecodeSize = buf.readUInt32LE(largeOff + 8);
      functionNameId = buf.readUInt32LE(largeOff + 12);
      infoOffset = buf.readUInt32LE(largeOff + 16);
      frameSize = buf.readUInt32LE(largeOff + 20);
      hasExceptionHandler = (buf[largeOff + 30] & 0x08) !== 0;
    } else {
      bytecodeOffset = w0 & 0x1ffffff;
      bytecodeSize = w1 & 0x7fff;
      functionNameId = w1 >>> 15;
      infoOffset = w2 & 0x1ffffff;
      frameSize = w2 >>> 25;
      hasExceptionHandler = (flags & 0x08) !== 0;
    }
    ensureBounds(bytecodeOffset, bytecodeSize);
    const exceptionHandlers = [];
    if (hasExceptionHandler) {
      const excOff = align4(infoOffset) + ((flags & 0x20) !== 0 ? 32 : 0);
      ensureBounds(excOff, 4);
      const excCount = buf.readUInt32LE(excOff);
      if (excCount > 10000) throw new Error("hbc_exc_table_too_large");
      ensureBounds(excOff + 4, excCount * 12);
      for (let h = 0; h < excCount; h += 1) {
        const entryOff = excOff + 4 + h * 12;
        exceptionHandlers.push({
          start: buf.readUInt32LE(entryOff),
          end: buf.readUInt32LE(entryOff + 4),
          target: buf.readUInt32LE(entryOff + 8),
        });
      }
    }
    functions.push({
      index: i,
      bytecodeOffset,
      bytecodeSize,
      functionNameId,
      infoOffset,
      frameSize,
      hasExceptionHandler,
      exceptionHandlers,
    });
  }

  off = align4(off);
  ensureBounds(off, stringKindCount * 4);
  off = align4(off + stringKindCount * 4);
  ensureBounds(off, identifierCount * 4);
  off = align4(off + identifierCount * 4);

  const smallStringsOff = off;
  ensureBounds(smallStringsOff, stringCount * 4);
  off = align4(smallStringsOff + stringCount * 4);

  const overflowStringsOff = off;
  ensureBounds(overflowStringsOff, overflowStringCount * 8);
  off = align4(overflowStringsOff + overflowStringCount * 8);

  const stringStorageOff = off;
  ensureBounds(stringStorageOff, stringStorageSize);
  off = align4(stringStorageOff + stringStorageSize);

  ensureBounds(off, arrayBufferSize);
  off = align4(off + arrayBufferSize);

  const objKeyBufferOff = off;
  ensureBounds(objKeyBufferOff, objKeyBufferSize);
  off = align4(objKeyBufferOff + objKeyBufferSize);

  const objValueBufferOff = off;
  ensureBounds(objValueBufferOff, objValueBufferSize);

  const strings = new Array(stringCount);
  for (let i = 0; i < stringCount; i += 1) {
    const entry = buf.readUInt32LE(smallStringsOff + i * 4);
    const isUtf16 = (entry & 1) !== 0;
    let strOff = (entry >>> 1) & 0x7fffff;
    let strLen = entry >>> 24;
    if (strLen === 0xff) {
      const ovIdx = strOff;
      if (ovIdx >= overflowStringCount) throw new Error("hbc_overflow_str_oob");
      strOff = buf.readUInt32LE(overflowStringsOff + ovIdx * 8);
      strLen = buf.readUInt32LE(overflowStringsOff + ovIdx * 8 + 4);
    }
    const byteLen = isUtf16 ? strLen * 2 : strLen;
    if (strOff + byteLen > stringStorageSize) {
      throw new Error("hbc_string_storage_oob");
    }
    const slice = buf.subarray(
      stringStorageOff + strOff,
      stringStorageOff + strOff + byteLen,
    );
    strings[i] = isUtf16 ? slice.toString("utf16le") : slice.toString("utf8");
  }

  return {
    buf,
    functions,
    strings,
    objKeyBuffer: buf.subarray(
      objKeyBufferOff,
      objKeyBufferOff + objKeyBufferSize,
    ),
    objValueBuffer: buf.subarray(
      objValueBufferOff,
      objValueBufferOff + objValueBufferSize,
    ),
  };
}

function decodeFunctionInstructions(hbc, fn) {
  const { buf } = hbc;
  const start = fn.bytecodeOffset;
  const end = start + fn.bytecodeSize;
  const instructions = [];
  let pc = 0;
  while (pc < fn.bytecodeSize) {
    const op = buf[start + pc];
    const len = HBC_V96_OP_LEN[op];
    if (!len || start + pc + len > end) {
      throw new Error("hbc_bad_opcode_or_alignment");
    }
    instructions.push({ pc, abs: start + pc, op, len });
    pc += len;
  }
  if (pc !== fn.bytecodeSize) throw new Error("hbc_misaligned_function");
  return instructions;
}

function readPutIdStringId(buf, insn) {
  switch (insn.op) {
    case 0x3b: // PutById
    case 0x3d: // TryPutById
      return buf.readUInt16LE(insn.abs + 4);
    case 0x3c: // PutByIdLong
    case 0x3e: // TryPutByIdLong
      return buf.readUInt32LE(insn.abs + 4);
    case 0x3f: // PutNewOwnByIdShort
      return buf[insn.abs + 3];
    case 0x40: // PutNewOwnById
    case 0x42: // PutNewOwnNEById
      return buf.readUInt16LE(insn.abs + 3);
    case 0x41: // PutNewOwnByIdLong
    case 0x43: // PutNewOwnNEByIdLong
      return buf.readUInt32LE(insn.abs + 3);
    default:
      return -1;
  }
}

function readGetIdStringId(buf, insn) {
  switch (insn.op) {
    case 0x36: // GetByIdShort
      return buf[insn.abs + 4];
    case 0x37: // GetById
    case 0x39: // TryGetById
      return buf.readUInt16LE(insn.abs + 4);
    case 0x38: // GetByIdLong
    case 0x3a: // TryGetByIdLong
      return buf.readUInt32LE(insn.abs + 4);
    default:
      return -1;
  }
}

function readLoadConstStringId(buf, insn) {
  if (insn.op === 0x73) return buf.readUInt16LE(insn.abs + 2);
  if (insn.op === 0x74) return buf.readUInt32LE(insn.abs + 2);
  return -1;
}

function collectFunctionStrings(hbc, instructions) {
  const { buf, strings } = hbc;
  const seen = new Set();
  for (const insn of instructions) {
    const strId = readLoadConstStringId(buf, insn);
    if (strId >= 0 && strId < strings.length) {
      seen.add(strings[strId]);
      continue;
    }
    const getId = readGetIdStringId(buf, insn);
    if (getId >= 0 && getId < strings.length) {
      seen.add(strings[getId]);
      continue;
    }
    const putId = readPutIdStringId(buf, insn);
    if (putId >= 0 && putId < strings.length) {
      seen.add(strings[putId]);
    }
  }
  return seen;
}

function hermesTruthy(val) {
  if (!val || val.kind === "unknown") return null;
  if (val.kind === "boolean") return val.value;
  if (val.kind === "number") return val.value !== 0 && !Number.isNaN(val.value);
  if (val.kind === "string") return val.value.length > 0;
  if (val.kind === "null" || val.kind === "undefined") return false;
  if (
    val.kind === "object" ||
    val.kind === "array" ||
    val.kind === "regexp" ||
    val.kind === "closure" ||
    val.kind === "error" ||
    val.kind === "url" ||
    val.kind === "iterator" ||
    val.kind === "thisObj"
  ) {
    return true;
  }
  return null;
}

function hermesTypeOf(val) {
  if (!val || val.kind === "unknown") return null;
  switch (val.kind) {
    case "undefined":
      return "undefined";
    case "boolean":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
    case "closure":
      return "function";
    case "null":
    case "object":
    case "array":
    case "regexp":
    case "url":
    case "error":
      return "object";
    default:
      return null;
  }
}

function hermesIsPrimitive(val) {
  return (
    val &&
    (val.kind === "undefined" ||
      val.kind === "null" ||
      val.kind === "boolean" ||
      val.kind === "number" ||
      val.kind === "string")
  );
}

function hermesToPrimitive(val) {
  if (val.kind === "undefined") return undefined;
  if (val.kind === "null") return null;
  return val.value;
}

function hermesStrictEq(left, right) {
  if (!left || !right || left.kind === "unknown" || right.kind === "unknown") {
    return null;
  }
  if (left.kind === "iterator" && right.kind === "undefined") return false;
  if (left.kind === "undefined" && right.kind === "iterator") return false;
  if (left.kind === "iterator" || right.kind === "iterator") {
    return left === right;
  }
  if (left.kind === "object" || right.kind === "object") {
    return left === right;
  }
  if (left.kind === "array" || right.kind === "array") {
    return left === right;
  }
  if (left.kind === "closure" || right.kind === "closure") {
    return left === right;
  }
  if (left.kind === "regexp" || right.kind === "regexp") {
    return left === right;
  }
  if (left.kind === "url" || right.kind === "url") {
    return left === right;
  }
  if (left.kind === "error" || right.kind === "error") {
    return left === right;
  }
  if (hermesIsPrimitive(left) && hermesIsPrimitive(right)) {
    return hermesToPrimitive(left) === hermesToPrimitive(right);
  }
  return null;
}

function hermesLooseEq(left, right) {
  if (!left || !right || left.kind === "unknown" || right.kind === "unknown") {
    return null;
  }
  const leftNullish = left.kind === "null" || left.kind === "undefined";
  const rightNullish = right.kind === "null" || right.kind === "undefined";
  if (leftNullish && rightNullish) return true;
  if ((leftNullish && !rightNullish) || (!leftNullish && rightNullish)) {
    if (
      left.kind === "string" ||
      left.kind === "number" ||
      left.kind === "boolean" ||
      left.kind === "object" ||
      left.kind === "array" ||
      left.kind === "regexp" ||
      left.kind === "url" ||
      left.kind === "error" ||
      left.kind === "closure" ||
      left.kind === "iterator" ||
      right.kind === "string" ||
      right.kind === "number" ||
      right.kind === "boolean" ||
      right.kind === "object" ||
      right.kind === "array" ||
      right.kind === "regexp" ||
      right.kind === "url" ||
      right.kind === "error" ||
      right.kind === "closure" ||
      right.kind === "iterator"
    ) {
      return false;
    }
    return null;
  }
  if (hermesIsPrimitive(left) && hermesIsPrimitive(right)) {
    return hermesToPrimitive(left) == hermesToPrimitive(right);
  }
  return null;
}

function hermesCompare(op, left, right) {
  if (!left || !right || left.kind === "unknown" || right.kind === "unknown") {
    return null;
  }
  switch (op) {
    case "eq":
      return hermesLooseEq(left, right);
    case "neq": {
      const eq = hermesLooseEq(left, right);
      return eq === null ? null : !eq;
    }
    case "strictEq":
      return hermesStrictEq(left, right);
    case "strictNeq": {
      const eq = hermesStrictEq(left, right);
      return eq === null ? null : !eq;
    }
    default:
      break;
  }
  if (!hermesIsPrimitive(left) || !hermesIsPrimitive(right)) return null;
  const lv = hermesToPrimitive(left);
  const rv = hermesToPrimitive(right);
  switch (op) {
    case "less":
      return lv < rv;
    case "notLess":
      return !(lv < rv);
    case "lessEq":
      return lv <= rv;
    case "notLessEq":
      return !(lv <= rv);
    case "greater":
      return lv > rv;
    case "notGreater":
      return !(lv > rv);
    case "greaterEq":
      return lv >= rv;
    case "notGreaterEq":
      return !(lv >= rv);
    default:
      return null;
  }
}

function evalJumpCondition(op, left, right) {
  switch (op) {
    case 0x90: // JmpTrue
    case 0x91: // JmpTrueLong
      return hermesTruthy(left);
    case 0x92: // JmpFalse
    case 0x93: {
      // JmpFalseLong
      const t = hermesTruthy(left);
      return t === null ? null : !t;
    }
    case 0x94: // JmpUndefined
    case 0x95: // JmpUndefinedLong
      if (!left || left.kind === "unknown") return null;
      return left.kind === "undefined";
    case 0x98:
    case 0x99:
    case 0x9c:
    case 0x9d:
      return hermesCompare("less", left, right);
    case 0x9a:
    case 0x9b:
    case 0x9e:
    case 0x9f:
      return hermesCompare("notLess", left, right);
    case 0xa0:
    case 0xa1:
    case 0xa4:
    case 0xa5:
      return hermesCompare("lessEq", left, right);
    case 0xa2:
    case 0xa3:
    case 0xa6:
    case 0xa7:
      return hermesCompare("notLessEq", left, right);
    case 0xa8:
    case 0xa9:
    case 0xac:
    case 0xad:
      return hermesCompare("greater", left, right);
    case 0xaa:
    case 0xab:
    case 0xae:
    case 0xaf:
      return hermesCompare("notGreater", left, right);
    case 0xb0:
    case 0xb1:
    case 0xb4:
    case 0xb5:
      return hermesCompare("greaterEq", left, right);
    case 0xb2:
    case 0xb3:
    case 0xb6:
    case 0xb7:
      return hermesCompare("notGreaterEq", left, right);
    case 0xb8:
    case 0xb9:
      return hermesCompare("eq", left, right);
    case 0xba:
    case 0xbb:
      return hermesCompare("neq", left, right);
    case 0xbc:
    case 0xbd:
      return hermesCompare("strictEq", left, right);
    case 0xbe:
    case 0xbf:
      return hermesCompare("strictNeq", left, right);
    default:
      return null;
  }
}

function readStackArgs(regs, frameSize, argCount) {
  const args = [];
  for (let i = 0; i < argCount; i += 1) {
    const regIdx = frameSize - 7 - i;
    args.push(
      regIdx >= 0
        ? (regs.get(regIdx) ?? { kind: "undefined" })
        : { kind: "unknown" },
    );
  }
  return args;
}

function invokeHermesMethod(receiver, name, fnArgs) {
  if (receiver.kind === "regexp" && !receiver.tainted && name === "test") {
    const arg0 = fnArgs[0] ?? { kind: "undefined" };
    if (!hermesIsPrimitive(arg0)) return { kind: "unknown" };
    return {
      kind: "boolean",
      value: receiver.value.test(String(hermesToPrimitive(arg0))),
    };
  }
  if (receiver.kind === "string") {
    const str = receiver.value;
    switch (name) {
      case "trim":
        return { kind: "string", value: str.trim() };
      case "toLowerCase":
        return { kind: "string", value: str.toLowerCase() };
      case "toUpperCase":
        return { kind: "string", value: str.toUpperCase() };
      case "split": {
        const sepArg = fnArgs[0];
        const limitArg = fnArgs[1];
        if (sepArg === undefined || sepArg.kind === "undefined") {
          return { kind: "array", items: [{ kind: "string", value: str }] };
        }
        const sep =
          sepArg.kind === "string"
            ? sepArg.value
            : sepArg.kind === "regexp" && !sepArg.tainted
              ? sepArg.value
              : null;
        if (sep === null) return { kind: "unknown" };
        let limit;
        if (limitArg !== undefined && limitArg.kind !== "undefined") {
          if (limitArg.kind !== "number") return { kind: "unknown" };
          limit = limitArg.value;
        }
        return {
          kind: "array",
          items: str
            .split(sep, limit)
            .map((part) => ({ kind: "string", value: part })),
        };
      }
      case "replace":
      case "replaceAll": {
        const patArg = fnArgs[0];
        const repArg = fnArgs[1];
        if (!patArg || !repArg) return { kind: "unknown" };
        if (repArg.kind !== "string") return { kind: "unknown" };
        const pat =
          patArg.kind === "string"
            ? patArg.value
            : patArg.kind === "regexp" && !patArg.tainted && name === "replace"
              ? patArg.value
              : null;
        if (pat === null) return { kind: "unknown" };
        const out =
          name === "replace"
            ? str.replace(pat, repArg.value)
            : str.replaceAll(pat, repArg.value);
        return { kind: "string", value: out };
      }
      case "slice":
      case "substring": {
        const startArg = fnArgs[0];
        const endArg = fnArgs[1];
        if (
          startArg !== undefined &&
          startArg.kind !== "undefined" &&
          startArg.kind !== "number"
        ) {
          return { kind: "unknown" };
        }
        if (
          endArg !== undefined &&
          endArg.kind !== "undefined" &&
          endArg.kind !== "number"
        ) {
          return { kind: "unknown" };
        }
        const start = startArg?.kind === "number" ? startArg.value : undefined;
        const end = endArg?.kind === "number" ? endArg.value : undefined;
        return {
          kind: "string",
          value:
            name === "slice"
              ? str.slice(start, end)
              : str.substring(start, end),
        };
      }
      case "startsWith":
      case "endsWith":
      case "includes": {
        const searchArg = fnArgs[0];
        const posArg = fnArgs[1];
        if (!searchArg || searchArg.kind !== "string")
          return { kind: "unknown" };
        if (
          posArg !== undefined &&
          posArg.kind !== "undefined" &&
          posArg.kind !== "number"
        ) {
          return { kind: "unknown" };
        }
        const pos = posArg?.kind === "number" ? posArg.value : undefined;
        return {
          kind: "boolean",
          value:
            name === "startsWith"
              ? str.startsWith(searchArg.value, pos)
              : name === "endsWith"
                ? str.endsWith(searchArg.value, pos)
                : str.includes(searchArg.value, pos),
        };
      }
      case "concat": {
        let out = str;
        for (const arg of fnArgs) {
          if (!hermesIsPrimitive(arg)) return { kind: "unknown" };
          out += String(hermesToPrimitive(arg));
        }
        return { kind: "string", value: out };
      }
      default:
        return { kind: "unknown" };
    }
  }
  return { kind: "unknown" };
}

function taintEscaped(value, seen = new Set()) {
  if (!value || seen.has(value)) return;
  seen.add(value);
  if (value.kind === "object") {
    value.tainted = true;
    for (const inner of value.props.values()) taintEscaped(inner, seen);
  } else if (value.kind === "array") {
    value.tainted = true;
    value.items.forEach((inner) => taintEscaped(inner, seen));
    value.items.fill({ kind: "unknown" });
  } else if (value.kind === "url" || value.kind === "regexp") {
    value.tainted = true;
  } else if (value.kind === "closure" || value.env) {
    for (let env = value.env; env; env = env.parent) {
      for (const [slot, inner] of env.slots) {
        taintEscaped(inner, seen);
        if (inner.kind !== "closure") {
          env.slots.set(slot, { kind: "unknown" });
        }
      }
    }
  }
}

function execHermesFunction(
  hbc,
  allInstructions,
  fnIndex,
  closureEnv,
  callArgs,
  options = {},
) {
  const { buf, strings, objKeyBuffer, objValueBuffer, functions } = hbc;
  const state = options.state ?? {
    steps: 0,
    maxSteps: MAX_EVAL_STEPS,
    maxDepth: MAX_EVAL_DEPTH,
  };
  const depth = options.depth ?? 0;
  const tolerantModuleInit = options.tolerantModuleInit === true;
  const captureTargetFnIndex = options.captureTargetFnIndex ?? -1;

  if (depth > state.maxDepth) {
    return { ok: false, reason: "config_value_not_statically_determinable" };
  }
  const fn = functions[fnIndex];
  const instructions = allInstructions[fnIndex];
  if (!fn || !instructions) {
    return { ok: false, reason: "unparseable_hermes_bytecode" };
  }

  const byPc = new Map(instructions.map((insn, idx) => [insn.pc, idx]));
  const regs = new Map();
  let ip = 0;
  let pendingException = null;
  let capturedTargetEnv = null;

  const protectedAt = (pc) =>
    options.protectedCall === true ||
    (fn.exceptionHandlers ?? []).some((h) => pc >= h.start && pc < h.end);

  const throwValue = (thrownVal) => {
    const curPc = instructions[ip]?.pc ?? -1;
    for (const handler of fn.exceptionHandlers ?? []) {
      if (curPc >= handler.start && curPc < handler.end) {
        const targetIdx = byPc.get(handler.target);
        if (targetIdx !== undefined) {
          pendingException = thrownVal;
          ip = targetIdx;
          return { caught: true };
        }
      }
    }
    return { caught: false, result: { ok: false, threw: thrownVal } };
  };

  const callValue = (callee, fnArgs) => {
    if (!callee || callee.kind === "unknown") {
      taintEscaped(callee);
      fnArgs.forEach((arg) => taintEscaped(arg));
      return { ok: true, value: { kind: "unknown" } };
    }
    if (callee.kind === "method") {
      const value = invokeHermesMethod(callee.receiver, callee.name, fnArgs);
      if (value.kind === "unknown") {
        taintEscaped(callee.receiver);
        fnArgs.forEach((arg) => taintEscaped(arg));
      }
      return { ok: true, value };
    }
    if (callee.kind === "closure") {
      return execHermesFunction(
        hbc,
        allInstructions,
        callee.fnIndex,
        callee.env,
        fnArgs,
        {
          state,
          depth: depth + 1,
          protectedCall: protectedAt(instructions[ip].pc),
        },
      );
    }
    if (
      callee.kind === "globalProp" &&
      callee.path.length === 1 &&
      callee.path[0] === "String"
    ) {
      const arg0 = fnArgs[0] ?? { kind: "undefined" };
      if (!hermesIsPrimitive(arg0)) {
        fnArgs.forEach((arg) => taintEscaped(arg));
        return { ok: true, value: { kind: "unknown" } };
      }
      return {
        ok: true,
        value: { kind: "string", value: String(hermesToPrimitive(arg0)) },
      };
    }
    taintEscaped(callee);
    fnArgs.forEach((arg) => taintEscaped(arg));
    return { ok: true, value: { kind: "unknown" } };
  };

  while (ip >= 0 && ip < instructions.length) {
    state.steps += 1;
    if (state.steps > state.maxSteps) {
      return { ok: false, reason: "config_value_not_statically_determinable" };
    }
    const insn = instructions[ip];
    const { abs, op, pc } = insn;

    if (op === 0x08) {
      regs.set(buf[abs + 1], regs.get(buf[abs + 2]) ?? { kind: "unknown" });
    } else if (op === 0x09) {
      regs.set(
        buf.readUInt32LE(abs + 1),
        regs.get(buf.readUInt32LE(abs + 5)) ?? { kind: "unknown" },
      );
    } else if (op === 0x6e) {
      regs.set(buf[abs + 1], { kind: "number", value: buf[abs + 2] });
    } else if (op === 0x6f) {
      regs.set(buf[abs + 1], {
        kind: "number",
        value: buf.readInt32LE(abs + 2),
      });
    } else if (op === 0x70) {
      regs.set(buf[abs + 1], {
        kind: "number",
        value: buf.readDoubleLE(abs + 2),
      });
    } else if (op === 0x73 || op === 0x74) {
      const strId = readLoadConstStringId(buf, insn);
      if (strId < 0 || strId >= strings.length) {
        return { ok: false, reason: "unparseable_hermes_bytecode" };
      }
      regs.set(buf[abs + 1], { kind: "string", value: strings[strId] });
    } else if (op === 0x75 || op === 0x76) {
      regs.set(buf[abs + 1], { kind: "undefined" });
    } else if (op === 0x77) {
      regs.set(buf[abs + 1], { kind: "null" });
    } else if (op === 0x78) {
      regs.set(buf[abs + 1], { kind: "boolean", value: true });
    } else if (op === 0x79) {
      regs.set(buf[abs + 1], { kind: "boolean", value: false });
    } else if (op === 0x7a) {
      regs.set(buf[abs + 1], { kind: "number", value: 0 });
    } else if (op === 0x6c || op === 0x6d) {
      const rDst = buf[abs + 1];
      const idx = op === 0x6c ? buf[abs + 2] : buf.readUInt32LE(abs + 2);
      regs.set(
        rDst,
        idx === 0
          ? { kind: "unknown" }
          : (callArgs[idx - 1] ?? { kind: "undefined" }),
      );
    } else if (op === 0x82) {
      regs.set(buf[abs + 1], { kind: "number", value: callArgs.length });
    } else if (op === 0x81) {
      const rDst = buf[abs + 1];
      const idxVal = regs.get(buf[abs + 2]);
      if (idxVal?.kind === "number" && Number.isInteger(idxVal.value)) {
        regs.set(rDst, callArgs[idxVal.value] ?? { kind: "undefined" });
      } else {
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x32) {
      regs.set(buf[abs + 1], {
        kind: "env",
        slots: new Map(),
        parent: closureEnv,
      });
    } else if (op === 0x29) {
      let cur = closureEnv;
      const level = buf[abs + 2];
      for (let i = 0; i < level && cur; i += 1) {
        cur = cur.parent;
      }
      regs.set(buf[abs + 1], cur ?? { kind: "unknown" });
    } else if (op === 0x2a || op === 0x2c) {
      const env = regs.get(buf[abs + 1]);
      const slotIdx = buf[abs + 2];
      const val = regs.get(buf[abs + 3]) ?? { kind: "unknown" };
      if (env?.kind === "env") {
        env.slots.set(slotIdx, val);
      }
    } else if (op === 0x2b || op === 0x2d) {
      const env = regs.get(buf[abs + 1]);
      const slotIdx = buf.readUInt16LE(abs + 2);
      const val = regs.get(buf[abs + 4]) ?? { kind: "unknown" };
      if (env?.kind === "env") {
        env.slots.set(slotIdx, val);
      }
    } else if (op === 0x2e || op === 0x2f) {
      const rDst = buf[abs + 1];
      const env = regs.get(buf[abs + 2]);
      const slotIdx = op === 0x2e ? buf[abs + 3] : buf.readUInt16LE(abs + 3);
      if (env?.kind === "env") {
        regs.set(rDst, env.slots.get(slotIdx) ?? { kind: "undefined" });
      } else {
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x64 || op === 0x65) {
      const rDst = buf[abs + 1];
      const envReg = regs.get(buf[abs + 2]);
      const env = envReg?.kind === "env" ? envReg : null;
      const funcId =
        op === 0x64 ? buf.readUInt16LE(abs + 3) : buf.readUInt32LE(abs + 3);
      if (funcId === captureTargetFnIndex) {
        capturedTargetEnv = env;
      }
      regs.set(rDst, { kind: "closure", fnIndex: funcId, env });
    } else if (op >= 0x66 && op <= 0x69) {
      // Generator and async closures are not executed here, but retain captured env for tainting.
      const env = regs.get(buf[abs + 2]);
      regs.set(buf[abs + 1], {
        kind: "unknown",
        env: env?.kind === "env" ? env : null,
      });
    } else if (op === 0x03) {
      regs.set(buf[abs + 1], { kind: "object", props: new Map() });
    } else if (op === 0x04) {
      const parent = regs.get(buf[abs + 2]);
      regs.set(buf[abs + 1], {
        kind: "object",
        props: new Map(),
        tainted: parent?.kind !== "null",
      });
    } else if (op === 0x01 || op === 0x02) {
      const rDst = buf[abs + 1];
      const numLit = buf.readUInt16LE(abs + 4);
      const keyIdx =
        op === 0x01 ? buf.readUInt16LE(abs + 6) : buf.readUInt32LE(abs + 6);
      const valIdx =
        op === 0x01 ? buf.readUInt16LE(abs + 8) : buf.readUInt32LE(abs + 10);
      let keys;
      let vals;
      try {
        keys = decodeSerializedBuffer(objKeyBuffer, keyIdx, numLit, strings);
        vals = decodeSerializedBuffer(objValueBuffer, valIdx, numLit, strings);
      } catch {
        return { ok: false, reason: "unparseable_hermes_bytecode" };
      }
      const props = new Map();
      for (let i = 0; i < numLit; i += 1) {
        const key = keys[i];
        if (key && key.kind === "string") {
          props.set(key.value, vals[i] ?? { kind: "unknown" });
        }
      }
      regs.set(rDst, { kind: "object", props });
    } else if (op === 0x07) {
      const size = buf.readUInt16LE(abs + 2);
      regs.set(buf[abs + 1], {
        kind: "array",
        items: new Array(Math.min(size, 1024)).fill({ kind: "undefined" }),
      });
    } else if (op === 0x84) {
      const rDst = buf[abs + 1];
      const patternId = buf.readUInt32LE(abs + 2);
      const flagsId = buf.readUInt32LE(abs + 6);
      if (patternId >= strings.length || flagsId >= strings.length) {
        return { ok: false, reason: "unparseable_hermes_bytecode" };
      }
      try {
        regs.set(rDst, {
          kind: "regexp",
          value: new RegExp(strings[patternId], strings[flagsId]),
        });
      } catch {
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x30) {
      regs.set(buf[abs + 1], { kind: "global" });
    } else if (
      op === 0x36 ||
      op === 0x37 ||
      op === 0x38 ||
      op === 0x39 ||
      op === 0x3a
    ) {
      const rDst = buf[abs + 1];
      const rawObj = regs.get(buf[abs + 2]);
      const obj =
        (rawObj?.kind === "url" || rawObj?.kind === "regexp") && rawObj.tainted
          ? { kind: "unknown" }
          : rawObj;
      const strId = readGetIdStringId(buf, insn);
      const propName =
        strId >= 0 && strId < strings.length ? strings[strId] : null;
      if (!obj || !propName) {
        regs.set(rDst, { kind: "unknown" });
      } else if (obj.kind === "global") {
        regs.set(rDst, { kind: "globalProp", path: [propName] });
      } else if (obj.kind === "globalProp") {
        const nextPath = [...obj.path, propName];
        if (
          nextPath[0] === "process" &&
          nextPath[1] === "env" &&
          nextPath.length === 3
        ) {
          if (propName.startsWith("EXPO_PUBLIC_")) {
            return {
              ok: false,
              reason: "uninlined_expo_public_env",
              uninlined: true,
            };
          }
          if (propName.startsWith("NEXT_PUBLIC_")) {
            regs.set(rDst, { kind: "undefined" });
          } else {
            regs.set(rDst, { kind: "unknown" });
          }
        } else {
          regs.set(rDst, { kind: "globalProp", path: nextPath });
        }
      } else if (obj.kind === "object") {
        regs.set(
          rDst,
          obj.tainted
            ? { kind: "unknown" }
            : (obj.props.get(propName) ?? {
                kind: propName in Object.prototype ? "unknown" : "undefined",
              }),
        );
      } else if (obj.kind === "string") {
        if (propName === "length") {
          regs.set(rDst, { kind: "number", value: obj.value.length });
        } else if (SUPPORTED_STRING_METHODS.has(propName)) {
          regs.set(rDst, { kind: "method", receiver: obj, name: propName });
        } else {
          regs.set(rDst, { kind: "unknown" });
        }
      } else if (obj.kind === "regexp") {
        regs.set(
          rDst,
          propName === "test"
            ? { kind: "method", receiver: obj, name: "test" }
            : { kind: "unknown" },
        );
      } else if (obj.kind === "array") {
        regs.set(
          rDst,
          obj.tainted
            ? { kind: "unknown" }
            : propName === "length"
              ? { kind: "number", value: obj.items.length }
              : { kind: "unknown" },
        );
      } else if (obj.kind === "url") {
        regs.set(
          rDst,
          SUPPORTED_URL_PROPS.has(propName)
            ? { kind: "string", value: obj.url[propName] }
            : { kind: "unknown" },
        );
      } else {
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (
      op === 0x3b ||
      op === 0x3c ||
      op === 0x3d ||
      op === 0x3e ||
      op === 0x3f ||
      op === 0x40 ||
      op === 0x41 ||
      op === 0x42 ||
      op === 0x43
    ) {
      const strId = readPutIdStringId(buf, insn);
      const obj = regs.get(buf[abs + 1]);
      if (obj?.kind === "object" && strId >= 0 && strId < strings.length) {
        obj.props.set(
          strings[strId],
          regs.get(buf[abs + 2]) ?? { kind: "unknown" },
        );
      } else {
        taintEscaped(obj);
      }
    } else if (op === 0x44 || op === 0x45) {
      const obj = regs.get(buf[abs + 1]);
      const val = regs.get(buf[abs + 2]) ?? { kind: "unknown" };
      const idx = op === 0x44 ? buf[abs + 3] : buf.readUInt32LE(abs + 3);
      if (obj?.kind === "array" && idx >= 0 && idx < 4096) {
        obj.items[idx] = val;
      } else {
        taintEscaped(obj);
      }
    } else if (op === 0x49) {
      const rDst = buf[abs + 1];
      const obj = regs.get(buf[abs + 2]);
      const key = regs.get(buf[abs + 3]);
      if (
        obj?.kind === "array" &&
        key?.kind === "number" &&
        Number.isInteger(key.value)
      ) {
        regs.set(
          rDst,
          obj.tainted
            ? { kind: "unknown" }
            : (obj.items[key.value] ?? { kind: "undefined" }),
        );
      } else if (obj?.kind === "object" && key?.kind === "string") {
        regs.set(
          rDst,
          obj.tainted
            ? { kind: "unknown" }
            : (obj.props.get(key.value) ?? {
                kind: key.value in Object.prototype ? "unknown" : "undefined",
              }),
        );
      } else {
        // The unknown entry may be any value held here, and may be changed next.
        taintEscaped(obj);
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x4a) {
      const obj = regs.get(buf[abs + 1]);
      const key = regs.get(buf[abs + 2]);
      const val = regs.get(buf[abs + 3]) ?? { kind: "unknown" };
      if (
        obj?.kind === "array" &&
        key?.kind === "number" &&
        Number.isInteger(key.value) &&
        key.value >= 0 &&
        key.value < 4096
      ) {
        obj.items[key.value] = val;
      } else if (obj?.kind === "object" && key?.kind === "string") {
        obj.props.set(key.value, val);
      } else {
        taintEscaped(obj);
      }
    } else if (op === 0x46 || op === 0x4c) {
      // PutOwnByVal / PutOwnGetterSetterByVal
      taintEscaped(regs.get(buf[abs + 1]));
    } else if (op === 0x47 || op === 0x48 || op === 0x4b) {
      // DelById / DelByIdLong / DelByVal
      taintEscaped(regs.get(buf[abs + 2]));
      regs.set(buf[abs + 1], { kind: "unknown" });
    } else if (op === 0x0b) {
      const t = hermesTruthy(regs.get(buf[abs + 2]));
      regs.set(
        buf[abs + 1],
        t === null ? { kind: "unknown" } : { kind: "boolean", value: !t },
      );
    } else if (op === 0x0d) {
      const ty = hermesTypeOf(regs.get(buf[abs + 2]));
      regs.set(
        buf[abs + 1],
        ty === null ? { kind: "unknown" } : { kind: "string", value: ty },
      );
    } else if (op >= 0x0e && op <= 0x15) {
      const opNames = [
        "eq",
        "strictEq",
        "neq",
        "strictNeq",
        "less",
        "lessEq",
        "greater",
        "greaterEq",
      ];
      const res = hermesCompare(
        opNames[op - 0x0e],
        regs.get(buf[abs + 2]),
        regs.get(buf[abs + 3]),
      );
      regs.set(
        buf[abs + 1],
        res === null ? { kind: "unknown" } : { kind: "boolean", value: res },
      );
    } else if (op === 0x16) {
      const left = regs.get(buf[abs + 2]);
      const right = regs.get(buf[abs + 3]);
      if (hermesIsPrimitive(left) && hermesIsPrimitive(right)) {
        const res = hermesToPrimitive(left) + hermesToPrimitive(right);
        if (typeof res === "string") {
          regs.set(buf[abs + 1], { kind: "string", value: res });
        } else if (typeof res === "number") {
          regs.set(buf[abs + 1], { kind: "number", value: res });
        } else {
          regs.set(buf[abs + 1], { kind: "unknown" });
        }
      } else {
        regs.set(buf[abs + 1], { kind: "unknown" });
      }
    } else if (op === 0x25) {
      const src = regs.get(buf[abs + 2]);
      if (src?.kind === "number") {
        regs.set(buf[abs + 1], { kind: "number", value: src.value + 1 });
      } else {
        regs.set(buf[abs + 1], { kind: "unknown" });
      }
    } else if (
      op === 0x51 ||
      op === 0x53 ||
      op === 0x54 ||
      op === 0x55 ||
      op === 0x4f ||
      op === 0x56
    ) {
      const rDst = buf[abs + 1];
      const callee = regs.get(buf[abs + 2]);
      let fnArgs = [];
      if (op === 0x51) {
        fnArgs = [];
      } else if (op === 0x53) {
        fnArgs = [regs.get(buf[abs + 4]) ?? { kind: "undefined" }];
      } else if (op === 0x54) {
        fnArgs = [
          regs.get(buf[abs + 4]) ?? { kind: "undefined" },
          regs.get(buf[abs + 5]) ?? { kind: "undefined" },
        ];
      } else if (op === 0x55) {
        fnArgs = [
          regs.get(buf[abs + 4]) ?? { kind: "undefined" },
          regs.get(buf[abs + 5]) ?? { kind: "undefined" },
          regs.get(buf[abs + 6]) ?? { kind: "undefined" },
        ];
      } else {
        const argCount = op === 0x4f ? buf[abs + 3] : buf.readUInt32LE(abs + 3);
        const stackArgs = readStackArgs(regs, fn.frameSize, argCount);
        fnArgs = stackArgs.slice(1);
        if (callee?.kind !== "method") taintEscaped(stackArgs[0]);
      }
      if (callee?.kind !== "method" && op >= 0x51 && op <= 0x55) {
        taintEscaped(regs.get(buf[abs + 3]));
      }
      const callRes = callValue(callee, fnArgs);
      if (!callRes.ok) {
        if (callRes.uninlined) return callRes;
        if (callRes.threw) {
          const handled = throwValue(callRes.threw);
          if (handled.caught) continue;
          if (tolerantModuleInit) {
            return {
              ok: false,
              reason: "config_value_not_statically_determinable",
            };
          }
          return handled.result;
        }
        if (tolerantModuleInit) {
          return {
            ok: false,
            reason: "config_value_not_statically_determinable",
          };
        }
        return callRes;
      } else {
        regs.set(rDst, callRes.value);
      }
    } else if (op === 0x52 || op === 0x58) {
      const rDst = buf[abs + 1];
      const argCount = buf[abs + 2];
      const targetFnId =
        op === 0x52 ? buf.readUInt16LE(abs + 3) : buf.readUInt32LE(abs + 3);
      const stackArgs = readStackArgs(regs, fn.frameSize, argCount);
      taintEscaped(stackArgs[0]);
      const callRes = execHermesFunction(
        hbc,
        allInstructions,
        targetFnId,
        null,
        stackArgs.slice(1),
        {
          state,
          depth: depth + 1,
          protectedCall: protectedAt(instructions[ip].pc),
        },
      );
      if (!callRes.ok) {
        if (callRes.uninlined) return callRes;
        if (callRes.threw) {
          const handled = throwValue(callRes.threw);
          if (handled.caught) continue;
          if (tolerantModuleInit) {
            return {
              ok: false,
              reason: "config_value_not_statically_determinable",
            };
          }
          return handled.result;
        }
        if (tolerantModuleInit) {
          return {
            ok: false,
            reason: "config_value_not_statically_determinable",
          };
        }
        return callRes;
      } else {
        regs.set(rDst, callRes.value);
      }
    } else if (op === 0x6a) {
      regs.set(buf[abs + 1], {
        kind: "thisObj",
        ctor: regs.get(buf[abs + 3]) ?? { kind: "unknown" },
      });
    } else if (op === 0x50 || op === 0x57) {
      const rDst = buf[abs + 1];
      const callee = regs.get(buf[abs + 2]);
      const argCount = op === 0x50 ? buf[abs + 3] : buf.readUInt32LE(abs + 3);
      const stackArgs = readStackArgs(regs, fn.frameSize, argCount);
      const arg1 = stackArgs[1];
      if (callee?.kind === "globalProp" && callee.path.length === 1) {
        const ctorName = callee.path[0];
        if (ctorName === "Error") {
          regs.set(rDst, {
            kind: "error",
            message: arg1?.kind === "string" ? arg1.value : "",
          });
        } else if (ctorName === "URL") {
          const arg2 = stackArgs[2];
          if (
            arg1?.kind === "string" &&
            (arg2 === undefined ||
              arg2.kind === "undefined" ||
              arg2.kind === "string")
          ) {
            try {
              const constructedUrl =
                arg2?.kind === "string"
                  ? new URL(arg1.value, arg2.value)
                  : new URL(arg1.value);
              regs.set(rDst, { kind: "url", url: constructedUrl });
            } catch (err) {
              const handled = throwValue({
                kind: "error",
                message: err?.message ?? "Invalid URL",
              });
              if (handled.caught) continue;
              return handled.result;
            }
          } else {
            stackArgs.forEach((arg) => taintEscaped(arg));
            regs.set(rDst, { kind: "unknown" });
          }
        } else if (ctorName === "Array") {
          if (
            argCount === 2 &&
            arg1?.kind === "number" &&
            Number.isInteger(arg1.value) &&
            arg1.value >= 0 &&
            arg1.value <= 1024
          ) {
            regs.set(rDst, {
              kind: "array",
              items: Array.from({ length: arg1.value }, () => ({
                kind: "undefined",
              })),
            });
          } else {
            regs.set(rDst, { kind: "array", items: stackArgs.slice(1) });
          }
        } else {
          taintEscaped(callee);
          stackArgs.forEach((arg) => taintEscaped(arg));
          regs.set(rDst, { kind: "unknown" });
        }
      } else {
        taintEscaped(callee);
        stackArgs.forEach((arg) => taintEscaped(arg));
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x6b) {
      const rDst = buf[abs + 1];
      const thisObj = regs.get(buf[abs + 2]) ?? { kind: "unknown" };
      const retObj = regs.get(buf[abs + 3]) ?? { kind: "unknown" };
      if (
        retObj.kind === "object" ||
        retObj.kind === "array" ||
        retObj.kind === "error" ||
        retObj.kind === "url" ||
        retObj.kind === "regexp" ||
        retObj.kind === "closure"
      ) {
        regs.set(rDst, retObj);
      } else {
        regs.set(rDst, thisObj);
      }
    } else if (op === 0x59 || op === 0x5a) {
      const rDst = buf[abs + 1];
      const builtinId = buf[abs + 2];
      const argCount = op === 0x59 ? buf[abs + 3] : buf.readUInt32LE(abs + 3);
      const stackArgs = readStackArgs(regs, fn.frameSize, argCount);
      if (builtinId === 0x2c) {
        // HermesBuiltin.copyDataProperties(target, source)
        const target = stackArgs[1];
        const source = stackArgs[2];
        if (target?.kind === "object") {
          if (source?.kind === "object") {
            if (source.tainted) target.tainted = true;
            for (const [k, v] of source.props) {
              target.props.set(k, v);
            }
          } else if (source?.kind !== "null" && source?.kind !== "undefined") {
            target.tainted = true;
          }
          regs.set(rDst, target);
        } else {
          taintEscaped(target);
          regs.set(rDst, { kind: "unknown" });
        }
      } else if (builtinId === 0x2d) {
        // HermesBuiltin.copyRestArgs(startIndex)
        const startArg = stackArgs[1];
        if (
          startArg?.kind === "number" &&
          Number.isInteger(startArg.value) &&
          startArg.value >= 0
        ) {
          regs.set(rDst, {
            kind: "array",
            items: callArgs.slice(startArg.value),
          });
        } else {
          regs.set(rDst, { kind: "unknown" });
        }
      } else {
        stackArgs.forEach((arg) => taintEscaped(arg));
        regs.set(rDst, { kind: "unknown" });
      }
    } else if (op === 0x8b) {
      const rDstIter = buf[abs + 1];
      const src = regs.get(buf[abs + 2]);
      if (src?.kind === "array" && !src.tainted) {
        regs.set(rDstIter, {
          kind: "iterator",
          items: src.items,
          index: 0,
        });
      } else {
        regs.set(rDstIter, { kind: "unknown" });
      }
    } else if (op === 0x8c) {
      const rDstVal = buf[abs + 1];
      const rIter = buf[abs + 2];
      const iter = regs.get(rIter);
      if (iter?.kind === "iterator") {
        if (iter.index < iter.items.length) {
          regs.set(rDstVal, iter.items[iter.index]);
          iter.index += 1;
        } else {
          regs.set(rIter, { kind: "undefined" });
          regs.set(rDstVal, { kind: "undefined" });
        }
      } else {
        regs.set(rDstVal, { kind: "unknown" });
      }
    } else if (op === 0x8d) {
      // IteratorClose — no-op in pure array iteration.
    } else if (op === 0x8e || op === 0x8f) {
      const rel =
        op === 0x8e ? buf.readInt8(abs + 1) : buf.readInt32LE(abs + 1);
      const targetIdx = byPc.get(pc + rel);
      if (targetIdx === undefined) {
        return { ok: false, reason: "unparseable_hermes_bytecode" };
      }
      ip = targetIdx;
      continue;
    } else if (op >= 0x90 && op <= 0x95) {
      const isLong = op % 2 === 1;
      const rel = isLong ? buf.readInt32LE(abs + 1) : buf.readInt8(abs + 1);
      const condReg = buf[abs + (isLong ? 5 : 2)];
      const decision = evalJumpCondition(op, regs.get(condReg), null);
      if (decision === null) {
        return {
          ok: false,
          reason: "config_value_not_statically_determinable",
        };
      }
      if (decision) {
        const targetIdx = byPc.get(pc + rel);
        if (targetIdx === undefined) {
          return { ok: false, reason: "unparseable_hermes_bytecode" };
        }
        ip = targetIdx;
        continue;
      }
    } else if (op >= 0x98 && op <= 0xbf) {
      const isLong = op % 2 === 1;
      const rel = isLong ? buf.readInt32LE(abs + 1) : buf.readInt8(abs + 1);
      const leftReg = buf[abs + (isLong ? 5 : 2)];
      const rightReg = buf[abs + (isLong ? 6 : 3)];
      const decision = evalJumpCondition(
        op,
        regs.get(leftReg),
        regs.get(rightReg),
      );
      if (decision === null) {
        return {
          ok: false,
          reason: "config_value_not_statically_determinable",
        };
      }
      if (decision) {
        const targetIdx = byPc.get(pc + rel);
        if (targetIdx === undefined) {
          return { ok: false, reason: "unparseable_hermes_bytecode" };
        }
        ip = targetIdx;
        continue;
      }
    } else if (op === 0x5c) {
      return {
        ok: true,
        value: regs.get(buf[abs + 1]) ?? { kind: "undefined" },
        capturedTargetEnv,
      };
    } else if (op === 0x5f) {
      const thrown = regs.get(buf[abs + 1]) ?? { kind: "unknown" };
      const handled = throwValue(thrown);
      if (handled.caught) continue;
      if (tolerantModuleInit) {
        return {
          ok: false,
          reason: "config_value_not_statically_determinable",
        };
      }
      return handled.result;
    } else if (op === 0x5d) {
      regs.set(buf[abs + 1], pendingException ?? { kind: "unknown" });
      pendingException = null;
    } else if (
      op === 0x00 ||
      op === 0x85 ||
      op === 0x86 ||
      op === 0x87 ||
      op === 0x88 ||
      op === 0x96 ||
      op === 0x97
    ) {
      return { ok: false, reason: "config_value_not_statically_determinable" };
    } else if (!NON_DST_OPCODES.has(op)) {
      regs.set(buf[abs + 1], { kind: "unknown" });
    }
    const target = regs.get(buf[abs + 1]);
    if (
      (!tolerantModuleInit || protectedAt(pc)) &&
      ((op >= 0x3b && op <= 0x46) || op === 0x4a || op === 0x4c) &&
      (!target || target.kind === "unknown" || hermesIsPrimitive(target))
    ) {
      return { ok: false, reason: "config_value_not_statically_determinable" };
    }
    const isRead = (op >= 0x36 && op <= 0x3a) || op === 0x49;
    if (
      (!tolerantModuleInit || protectedAt(pc)) &&
      (isRead || (op >= 0x4f && op <= 0x5a)) &&
      (regs.get(buf[abs + 1])?.kind === "unknown" ||
        // Reading below an unknown global may throw; process.env and the
        // prototype read that Hermes emits for `new X()` do not.
        (protectedAt(pc) &&
          regs.get(buf[abs + 1])?.kind === "globalProp" &&
          regs.get(buf[abs + 1]).path.length > 1 &&
          regs.get(buf[abs + 1]).path[1] !== "prototype" &&
          regs.get(buf[abs + 1]).path.join(".") !== "process.env"))
    ) {
      return { ok: false, reason: "config_value_not_statically_determinable" };
    }
    ip += 1;
  }

  return {
    ok: true,
    value: { kind: "undefined" },
    capturedTargetEnv,
  };
}

function extractModuleClosureEnv(
  hbc,
  allInstructions,
  closureCreators,
  targetFnIndex,
) {
  const creators = closureCreators.get(targetFnIndex);
  if (!creators || creators.size !== 1) return { ok: true, env: null };
  const [factoryFnIndex] = creators;
  const initRes = execHermesFunction(
    hbc,
    allInstructions,
    factoryFnIndex,
    null,
    [],
    {
      tolerantModuleInit: true,
      captureTargetFnIndex: targetFnIndex,
    },
  );
  if (!initRes.ok) return initRes;
  return { ok: true, env: initRes.capturedTargetEnv ?? null };
}

function inspectHermesNativeIntent(
  hbc,
  allInstructions,
  intentFnIndex,
  intentModuleEnv,
  effective,
  expected,
) {
  const { buf, strings } = hbc;
  const instructions = allInstructions[intentFnIndex];
  const candidateSet = new Set(SUPPORTED_CALLBACK_CANDIDATES);
  if (
    effective.mode === "configured" &&
    typeof effective.callbackUri === "string"
  ) {
    candidateSet.add(effective.callbackUri.split(/[?#]/, 1)[0]);
  }
  for (const insn of instructions) {
    const strId = readLoadConstStringId(buf, insn);
    if (strId >= 0 && strId < strings.length) {
      const normalized = strings[strId].trim().split(/[?#]/, 1)[0];
      if (
        /^drtspassenger:\/\//.test(normalized) &&
        normalized !== PAYMENT_RETURN_URI
      ) {
        candidateSet.add(normalized);
      }
    }
  }

  const callIntent = (pathStr, initialBool) => {
    const res = execHermesFunction(
      hbc,
      allInstructions,
      intentFnIndex,
      intentModuleEnv,
      [
        {
          kind: "object",
          props: new Map([
            ["path", { kind: "string", value: pathStr }],
            ["initial", { kind: "boolean", value: initialBool }],
          ]),
        },
      ],
    );
    if (!res.ok) {
      if (res.uninlined) {
        return {
          ok: false,
          status: "invalid",
          reason: "uninlined_expo_public_env",
        };
      }
      return {
        ok: false,
        status: "unknown",
        reason: "native_intent_not_statically_determinable",
      };
    }
    if (res.value?.kind !== "string") {
      return {
        ok: false,
        status: "unknown",
        reason: "native_intent_not_statically_determinable",
      };
    }
    return { ok: true, value: res.value.value };
  };

  const unrelated = callIntent("drtspassenger://unrelated/path", false);
  if (!unrelated.ok) return unrelated;
  if (unrelated.value !== "drtspassenger://unrelated/path") {
    return {
      ok: false,
      status: "mismatch",
      reason: "native_intent_callback_mismatch",
    };
  }

  const matchingCallbacks = [];
  for (const candidate of candidateSet) {
    const warm = callIntent(candidate, false);
    if (!warm.ok) return warm;
    const cold = callIntent(candidate, true);
    if (!cold.ok) return cold;
    if (warm.value === "" && cold.value === "/") {
      matchingCallbacks.push(candidate);
    }
  }

  const matched =
    matchingCallbacks.length === 1 &&
    sha256Text(matchingCallbacks[0]) === expected.callbackUriSha256;
  return matched
    ? { ok: true, matches: true }
    : {
        ok: false,
        status: "mismatch",
        reason: "native_intent_callback_mismatch",
      };
}

function inspectHermesBundle(bundleBuffer, expected) {
  const version =
    bundleBuffer.length >= 12 ? bundleBuffer.readUInt32LE(8) : null;
  if (version !== SUPPORTED_HERMES_BYTECODE_VERSION) {
    return {
      status: "unknown",
      reason: "unsupported_hermes_bytecode_version",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {},
    };
  }

  let hbc;
  let allInstructions;
  try {
    hbc = parseHbcV96(bundleBuffer);
    allInstructions = hbc.functions.map((fn) =>
      decodeFunctionInstructions(hbc, fn),
    );
  } catch {
    return {
      status: "unknown",
      reason: "unparseable_hermes_bytecode",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {},
    };
  }

  const configReaderCandidates = new Set();
  const nativeIntentCandidates = new Set();
  const closureCreators = new Map();

  for (let fnIdx = 0; fnIdx < hbc.functions.length; fnIdx += 1) {
    const fn = hbc.functions[fnIdx];
    const fnName =
      fn.functionNameId < hbc.strings.length
        ? hbc.strings[fn.functionNameId]
        : "";
    if (fnName === "readNativePassengerBootstrapConfig") {
      configReaderCandidates.add(fn.index);
    } else if (fnName === "redirectSystemPath") {
      nativeIntentCandidates.add(fn.index);
    }

    const closureReg = new Map();
    const { buf, strings } = hbc;
    for (const insn of allInstructions[fnIdx]) {
      const { abs, op } = insn;
      if (op === 0x64 || op === 0x65) {
        const funcId =
          op === 0x64 ? buf.readUInt16LE(abs + 3) : buf.readUInt32LE(abs + 3);
        closureReg.set(buf[abs + 1], funcId);
        let owners = closureCreators.get(funcId);
        if (!owners) {
          owners = new Set();
          closureCreators.set(funcId, owners);
        }
        owners.add(fnIdx);
      } else if (op === 0x08) {
        const dst = buf[abs + 1];
        const src = buf[abs + 2];
        if (closureReg.has(src)) closureReg.set(dst, closureReg.get(src));
        else closureReg.delete(dst);
      } else if (op === 0x09) {
        const dst = buf.readUInt32LE(abs + 1);
        const src = buf.readUInt32LE(abs + 5);
        if (closureReg.has(src)) closureReg.set(dst, closureReg.get(src));
        else closureReg.delete(dst);
      } else if (
        op === 0x3b ||
        op === 0x3c ||
        op === 0x3d ||
        op === 0x3e ||
        op === 0x3f ||
        op === 0x40 ||
        op === 0x41 ||
        op === 0x42 ||
        op === 0x43
      ) {
        const strId = readPutIdStringId(buf, insn);
        const propName =
          strId >= 0 && strId < strings.length ? strings[strId] : null;
        const rVal = buf[abs + 2];
        if (
          propName === "readNativePassengerBootstrapConfig" &&
          closureReg.has(rVal)
        ) {
          configReaderCandidates.add(closureReg.get(rVal));
        } else if (propName === "redirectSystemPath" && closureReg.has(rVal)) {
          nativeIntentCandidates.add(closureReg.get(rVal));
        }
      } else if (!NON_DST_OPCODES.has(op)) {
        closureReg.delete(buf[abs + 1]);
      }
    }
  }

  if (configReaderCandidates.size === 0) {
    return {
      status: "unknown",
      reason: "config_reader_not_found",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: { configReaderLocated: false },
    };
  }
  if (configReaderCandidates.size > 1) {
    return {
      status: "unknown",
      reason: "duplicate_config_reader_candidates",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: { configReaderLocated: false },
    };
  }

  const [configFnIndex] = configReaderCandidates;
  const configInstructions = allInstructions[configFnIndex];
  const fnStrings = collectFunctionStrings(hbc, configInstructions);
  const requiredMarkers = [
    "mode",
    "apiBaseUrl",
    "callbackUri",
    "passenger_mode_unconfigured",
    "passenger_connection_unconfigured",
  ];
  if (!requiredMarkers.every((marker) => fnStrings.has(marker))) {
    return {
      status: "unknown",
      reason: "config_reader_structure_unrecognized",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: { configReaderLocated: false },
    };
  }

  const configEnvRes = extractModuleClosureEnv(
    hbc,
    allInstructions,
    closureCreators,
    configFnIndex,
  );
  if (!configEnvRes.ok) {
    return {
      status: configEnvRes.uninlined ? "invalid" : "unknown",
      reason: configEnvRes.reason,
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {
        configReaderLocated: true,
        uninlinedEnvAbsent: configEnvRes.uninlined ? false : null,
      },
    };
  }

  const execResult = execHermesFunction(
    hbc,
    allInstructions,
    configFnIndex,
    configEnvRes.env,
    [],
  );
  if (!execResult.ok) {
    if (execResult.uninlined) {
      return {
        status: "invalid",
        reason: "uninlined_expo_public_env",
        bundleFormat: "hermes-bytecode",
        hermesBytecodeVersion: version,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: false,
        },
      };
    }
    if (execResult.threw?.kind === "error") {
      const message = execResult.threw.message;
      if (
        message === "passenger_mode_unconfigured" ||
        message === "passenger_connection_unconfigured"
      ) {
        return {
          status: "invalid",
          reason:
            message === "passenger_mode_unconfigured"
              ? "bundled_mode_unconfigured"
              : "bundled_connection_unconfigured",
          bundleFormat: "hermes-bytecode",
          hermesBytecodeVersion: version,
          checks: {
            configReaderLocated: true,
            uninlinedEnvAbsent: true,
            effectiveConfigValid: false,
          },
        };
      }
    }
    return {
      status: "unknown",
      reason: execResult.reason ?? "config_value_not_statically_determinable",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {
        configReaderLocated: true,
        uninlinedEnvAbsent: null,
      },
    };
  }

  if (
    !execResult.value ||
    execResult.value.kind !== "object" ||
    execResult.value.tainted === true
  ) {
    return {
      status: "unknown",
      reason: "config_value_not_statically_determinable",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {
        configReaderLocated: true,
      },
    };
  }

  const retMode = execResult.value.props.get("mode");
  let effective;
  if (retMode?.kind === "string" && retMode.value === "demo") {
    effective = { mode: "demo" };
  } else if (retMode?.kind === "string" && retMode.value === "configured") {
    const retBaseUrl = execResult.value.props.get("baseUrl");
    const retCallbackUri = execResult.value.props.get("callbackUri");
    if (retBaseUrl?.kind !== "string" || retCallbackUri?.kind !== "string") {
      return {
        status: "unknown",
        reason: "config_value_not_statically_determinable",
        bundleFormat: "hermes-bytecode",
        hermesBytecodeVersion: version,
        checks: {
          configReaderLocated: true,
        },
      };
    }
    effective = {
      mode: "configured",
      baseUrl: retBaseUrl.value,
      callbackUri: retCallbackUri.value,
    };
  } else {
    return {
      status: "unknown",
      reason: "config_value_not_statically_determinable",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {
        configReaderLocated: true,
      },
    };
  }

  const modeMatches = effective.mode === expected.mode;
  const apiBaseUrlMatches =
    expected.mode === "demo"
      ? null
      : effective.mode === "configured" &&
        sha256Text(effective.baseUrl) === expected.apiBaseUrlSha256;
  const oauthCallbackUriMatches =
    expected.mode === "demo"
      ? null
      : effective.mode === "configured" &&
        sha256Text(effective.callbackUri) === expected.callbackUriSha256;

  let nativeIntentChecked = false;
  let nativeIntentCallbackMatches = null;
  if (nativeIntentCandidates.size > 1) {
    return {
      status: "unknown",
      reason: "ambiguous_native_intent_candidates",
      bundleFormat: "hermes-bytecode",
      hermesBytecodeVersion: version,
      checks: {
        configReaderLocated: true,
        uninlinedEnvAbsent: true,
        effectiveConfigValid: true,
        modeMatches,
        apiBaseUrlMatches,
        oauthCallbackUriMatches,
        nativeIntentChecked: false,
        nativeIntentCallbackMatches: null,
      },
    };
  }
  if (expected.mode === "configured" && nativeIntentCandidates.size === 0) {
    if (
      modeMatches === true &&
      apiBaseUrlMatches === true &&
      oauthCallbackUriMatches === true
    ) {
      return {
        status: "unknown",
        reason: "native_intent_not_found",
        bundleFormat: "hermes-bytecode",
        hermesBytecodeVersion: version,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: true,
          effectiveConfigValid: true,
          modeMatches,
          apiBaseUrlMatches,
          oauthCallbackUriMatches,
          nativeIntentChecked: false,
          nativeIntentCallbackMatches: null,
        },
      };
    }
  }
  if (nativeIntentCandidates.size === 1 && expected.mode === "configured") {
    nativeIntentChecked = true;
    const [intentFnIndex] = nativeIntentCandidates;
    const intentEnvRes = extractModuleClosureEnv(
      hbc,
      allInstructions,
      closureCreators,
      intentFnIndex,
    );
    if (!intentEnvRes.ok) {
      return {
        status: intentEnvRes.uninlined ? "invalid" : "unknown",
        reason: intentEnvRes.reason,
        bundleFormat: "hermes-bytecode",
        hermesBytecodeVersion: version,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: intentEnvRes.uninlined ? false : null,
          effectiveConfigValid: true,
          modeMatches,
          apiBaseUrlMatches,
          oauthCallbackUriMatches,
          nativeIntentChecked: true,
          nativeIntentCallbackMatches: intentEnvRes.uninlined ? false : null,
        },
      };
    }
    const intentResult = inspectHermesNativeIntent(
      hbc,
      allInstructions,
      intentFnIndex,
      intentEnvRes.env,
      effective,
      expected,
    );
    if (!intentResult.ok) {
      if (intentResult.reason === "uninlined_expo_public_env") {
        return {
          status: "invalid",
          reason: intentResult.reason,
          bundleFormat: "hermes-bytecode",
          hermesBytecodeVersion: version,
          checks: {
            configReaderLocated: true,
            uninlinedEnvAbsent: false,
            effectiveConfigValid: true,
            modeMatches,
            apiBaseUrlMatches,
            oauthCallbackUriMatches,
            nativeIntentChecked: true,
            nativeIntentCallbackMatches: false,
          },
        };
      }
      if (intentResult.status === "unknown") {
        if (
          modeMatches === true &&
          apiBaseUrlMatches === true &&
          oauthCallbackUriMatches === true
        ) {
          return {
            status: "unknown",
            reason: intentResult.reason,
            bundleFormat: "hermes-bytecode",
            hermesBytecodeVersion: version,
            checks: {
              configReaderLocated: true,
              uninlinedEnvAbsent: true,
              effectiveConfigValid: true,
              modeMatches,
              apiBaseUrlMatches,
              oauthCallbackUriMatches,
              nativeIntentChecked: true,
              nativeIntentCallbackMatches: null,
            },
          };
        }
        nativeIntentCallbackMatches = null;
      } else {
        nativeIntentCallbackMatches = false;
      }
    } else {
      nativeIntentCallbackMatches = true;
    }
  }

  return buildVerdictFromMatches({
    expectedMode: expected.mode,
    bundleFormat: "hermes-bytecode",
    hermesBytecodeVersion: version,
    modeMatches,
    apiBaseUrlMatches,
    oauthCallbackUriMatches,
    nativeIntentChecked,
    nativeIntentCallbackMatches,
  });
}

// ============================================================================
// Plain Metro JS Bundle Lexical Scanner & Frozen Sandbox Evaluator
// ============================================================================

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "new",
  "else",
  "do",
]);

function skipJsString(source, start, quote) {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function skipJsRegex(source, start) {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
      return i;
    } else if (ch === "\n") {
      return start + 1;
    }
    i += 1;
  }
  return source.length;
}

function skipTemplateLiteral(source, start) {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && source[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === "'" || c === '"') {
          i = skipJsString(source, i, c);
        } else if (c === "`") {
          i = skipTemplateLiteral(source, i);
        } else if (c === "/" && source[i + 1] === "/") {
          const nl = source.indexOf("\n", i + 2);
          i = nl === -1 ? source.length : nl + 1;
        } else if (c === "/" && source[i + 1] === "*") {
          const end = source.indexOf("*/", i + 2);
          i = end === -1 ? source.length : end + 2;
        } else {
          if (c === "{") depth += 1;
          else if (c === "}") depth -= 1;
          i += 1;
        }
      }
      continue;
    }
    i += 1;
  }
  return source.length;
}

function isIdentChar(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_" ||
    ch === "$"
  );
}

function extractMetroModules(source) {
  const modules = [];
  let i = 0;
  let canStartRegex = true;

  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipJsString(source, i, ch);
      canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      i = skipTemplateLiteral(source, i);
      canStartRegex = false;
      continue;
    }
    if (ch === "/") {
      if (source[i + 1] === "/") {
        const nl = source.indexOf("\n", i + 2);
        i = nl === -1 ? source.length : nl + 1;
        continue;
      }
      if (source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (canStartRegex) {
        i = skipJsRegex(source, i);
        canStartRegex = false;
        continue;
      }
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (isIdentChar(ch)) {
      const start = i;
      while (i < source.length && isIdentChar(source[i])) i += 1;
      const ident = source.slice(start, i);
      if (ident === "__d") {
        let j = i;
        while (j < source.length && /\s/.test(source[j])) j += 1;
        const prev = start > 0 ? source[start - 1] : "";
        if (prev !== "." && source[j] === "(") {
          let depth = 1;
          let k = j + 1;
          let innerCanRegex = true;
          while (k < source.length && depth > 0) {
            const c = source[k];
            if (c === "'" || c === '"') {
              k = skipJsString(source, k, c);
              innerCanRegex = false;
            } else if (c === "`") {
              k = skipTemplateLiteral(source, k);
              innerCanRegex = false;
            } else if (c === "/" && source[k + 1] === "/") {
              const nl = source.indexOf("\n", k + 2);
              k = nl === -1 ? source.length : nl + 1;
            } else if (c === "/" && source[k + 1] === "*") {
              const end = source.indexOf("*/", k + 2);
              k = end === -1 ? source.length : end + 2;
            } else if (c === "/" && innerCanRegex) {
              k = skipJsRegex(source, k);
              innerCanRegex = false;
            } else if (isIdentChar(c)) {
              const idStart = k;
              while (k < source.length && isIdentChar(source[k])) k += 1;
              innerCanRegex = REGEX_PRECEDING_KEYWORDS.has(
                source.slice(idStart, k),
              );
            } else {
              if (c === "(") {
                depth += 1;
                innerCanRegex = true;
              } else if (c === ")") {
                depth -= 1;
                innerCanRegex = false;
              } else if (c === "]" || c === "}") {
                innerCanRegex = false;
              } else if (!/\s/.test(c)) {
                innerCanRegex = "=[{,;:?!&|^~+-*%<>".includes(c);
              }
              k += 1;
            }
          }
          if (depth === 0) {
            modules.push(source.slice(start, k));
            i = k;
            canStartRegex = false;
            continue;
          }
        }
      }
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(ident);
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      canStartRegex = false;
    } else if (!/\s/.test(ch)) {
      canStartRegex = "([={,;:?!&|^~+-*%<>".includes(ch);
    }
    i += 1;
  }
  return modules;
}

function evaluateMetroModuleInSandbox(moduleCode) {
  let factory = null;
  const sandboxGlobal = {
    process: Object.freeze({ env: Object.freeze({}) }),
    URL,
  };
  const context = vm.createContext({
    ...sandboxGlobal,
    __d(fn) {
      factory = fn;
    },
  });
  vm.runInContext(moduleCode, context, {
    filename: "metro-module.js",
    timeout: 1_000,
  });
  if (typeof factory !== "function") {
    throw new Error("missing_factory");
  }
  const mod = { exports: {} };
  const forbiddenRequire = () => {
    throw new Error("unexpected_runtime_require");
  };
  factory(
    sandboxGlobal,
    forbiddenRequire,
    forbiddenRequire,
    forbiddenRequire,
    mod,
    mod.exports,
    [],
  );
  return mod.exports;
}

function mightExportSymbol(code, symbolName) {
  return (
    code.includes(`.${symbolName}`) ||
    code.includes(`["${symbolName}"]`) ||
    code.includes(`['${symbolName}']`) ||
    code.includes(`"${symbolName}"`) ||
    code.includes(`'${symbolName}'`)
  );
}

function verifyConfigReaderStructure(fn) {
  try {
    const demo = fn({
      mode: "demo",
      apiBaseUrl: undefined,
      callbackUri: undefined,
    });
    if (!demo || demo.mode !== "demo") return false;

    let badUrlErr = null;
    try {
      fn({
        mode: "configured",
        apiBaseUrl: "http://invalid.example",
        callbackUri: "drtspassenger://auth/callback",
      });
    } catch (err) {
      badUrlErr = err?.message ?? String(err);
    }
    if (badUrlErr !== "passenger_connection_unconfigured") return false;

    let badModeErr = null;
    try {
      fn({
        mode: "invalid",
        apiBaseUrl: undefined,
        callbackUri: undefined,
      });
    } catch (err) {
      badModeErr = err?.message ?? String(err);
    }
    if (badModeErr !== "passenger_mode_unconfigured") return false;

    return true;
  } catch {
    return false;
  }
}

function extractStringLiterals(code) {
  const values = [];
  let i = 0;
  let canStartRegex = true;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"') {
      const end = skipJsString(code, i, ch);
      values.push(code.slice(i + 1, end - 1));
      i = end;
      canStartRegex = false;
    } else if (ch === "`") {
      i = skipTemplateLiteral(code, i);
      canStartRegex = false;
    } else if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl + 1;
    } else if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
    } else if (ch === "/" && canStartRegex) {
      i = skipJsRegex(code, i);
      canStartRegex = false;
    } else if (isIdentChar(ch)) {
      const start = i;
      while (i < code.length && isIdentChar(code[i])) i += 1;
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(code.slice(start, i));
    } else {
      if (ch === ")" || ch === "]" || ch === "}") canStartRegex = false;
      else if (!/\s/.test(ch))
        canStartRegex = "([={,;:?!&|^~+-*%<>".includes(ch);
      i += 1;
    }
  }
  return values;
}

function inspectMetroJsBundle(bundleBuffer, expected) {
  const probeLen = Math.min(bundleBuffer.length, 8192);
  if (bundleBuffer.subarray(0, probeLen).includes(0)) {
    return {
      status: "unknown",
      reason: "unsupported_bundle_format",
      bundleFormat: "unknown",
      hermesBytecodeVersion: null,
      checks: {},
    };
  }
  const source = bundleBuffer.toString("utf8");
  const modules = extractMetroModules(source);
  const configCandidates = [];
  const intentCandidates = [];

  for (const moduleCode of modules) {
    const checkConfig = mightExportSymbol(
      moduleCode,
      "readNativePassengerBootstrapConfig",
    );
    const checkIntent = mightExportSymbol(moduleCode, "redirectSystemPath");
    if (!checkConfig && !checkIntent) continue;
    let exportsObj;
    try {
      exportsObj = evaluateMetroModuleInSandbox(moduleCode);
    } catch {
      continue;
    }
    if (
      checkConfig &&
      typeof exportsObj.readNativePassengerBootstrapConfig === "function"
    ) {
      configCandidates.push({
        code: moduleCode,
        fn: exportsObj.readNativePassengerBootstrapConfig,
      });
    }
    if (checkIntent && typeof exportsObj.redirectSystemPath === "function") {
      intentCandidates.push({
        code: moduleCode,
        fn: exportsObj.redirectSystemPath,
      });
    }
  }

  if (configCandidates.length === 0) {
    return {
      status: "unknown",
      reason: "config_reader_not_found",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: { configReaderLocated: false },
    };
  }
  if (configCandidates.length > 1) {
    return {
      status: "unknown",
      reason: "duplicate_config_reader_candidates",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: { configReaderLocated: false },
    };
  }

  const configCandidate = configCandidates[0];
  if (!verifyConfigReaderStructure(configCandidate.fn)) {
    return {
      status: "unknown",
      reason: "config_reader_structure_unrecognized",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: { configReaderLocated: false },
    };
  }

  if (/process\.env\.EXPO_PUBLIC_/.test(configCandidate.code)) {
    return {
      status: "invalid",
      reason: "uninlined_expo_public_env",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: {
        configReaderLocated: true,
        uninlinedEnvAbsent: false,
      },
    };
  }

  let effective;
  try {
    effective = configCandidate.fn();
  } catch (err) {
    const message = err?.message ?? String(err);
    if (message === "passenger_mode_unconfigured") {
      return {
        status: "invalid",
        reason: "bundled_mode_unconfigured",
        bundleFormat: "metro-js",
        hermesBytecodeVersion: null,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: true,
          effectiveConfigValid: false,
        },
      };
    }
    if (message === "passenger_connection_unconfigured") {
      return {
        status: "invalid",
        reason: "bundled_connection_unconfigured",
        bundleFormat: "metro-js",
        hermesBytecodeVersion: null,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: true,
          effectiveConfigValid: false,
        },
      };
    }
    return {
      status: "unknown",
      reason: "config_reader_structure_unrecognized",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: { configReaderLocated: false },
    };
  }

  if (!effective || typeof effective !== "object") {
    return {
      status: "unknown",
      reason: "config_reader_structure_unrecognized",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: { configReaderLocated: false },
    };
  }

  const modeMatches = effective.mode === expected.mode;
  const apiBaseUrlMatches =
    expected.mode === "demo"
      ? null
      : effective.mode === "configured" &&
        typeof effective.baseUrl === "string" &&
        sha256Text(effective.baseUrl) === expected.apiBaseUrlSha256;
  const oauthCallbackUriMatches =
    expected.mode === "demo"
      ? null
      : effective.mode === "configured" &&
        typeof effective.callbackUri === "string" &&
        sha256Text(effective.callbackUri) === expected.callbackUriSha256;

  let nativeIntentChecked = false;
  let nativeIntentCallbackMatches = null;
  if (intentCandidates.length > 1) {
    return {
      status: "unknown",
      reason: "ambiguous_native_intent_candidates",
      bundleFormat: "metro-js",
      hermesBytecodeVersion: null,
      checks: {
        configReaderLocated: true,
        uninlinedEnvAbsent: true,
        effectiveConfigValid: true,
        modeMatches,
        apiBaseUrlMatches,
        oauthCallbackUriMatches,
        nativeIntentChecked: false,
        nativeIntentCallbackMatches: null,
      },
    };
  }
  if (expected.mode === "configured" && intentCandidates.length === 0) {
    if (
      modeMatches === true &&
      apiBaseUrlMatches === true &&
      oauthCallbackUriMatches === true
    ) {
      return {
        status: "unknown",
        reason: "native_intent_not_found",
        bundleFormat: "metro-js",
        hermesBytecodeVersion: null,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: true,
          effectiveConfigValid: true,
          modeMatches,
          apiBaseUrlMatches,
          oauthCallbackUriMatches,
          nativeIntentChecked: false,
          nativeIntentCallbackMatches: null,
        },
      };
    }
  }
  if (intentCandidates.length === 1 && expected.mode === "configured") {
    nativeIntentChecked = true;
    const intentCandidate = intentCandidates[0];
    if (/process\.env\.EXPO_PUBLIC_/.test(intentCandidate.code)) {
      return {
        status: "invalid",
        reason: "uninlined_expo_public_env",
        bundleFormat: "metro-js",
        hermesBytecodeVersion: null,
        checks: {
          configReaderLocated: true,
          uninlinedEnvAbsent: false,
          effectiveConfigValid: true,
          modeMatches,
          apiBaseUrlMatches,
          oauthCallbackUriMatches,
          nativeIntentChecked: true,
          nativeIntentCallbackMatches: false,
        },
      };
    }
    const candidateSet = new Set(SUPPORTED_CALLBACK_CANDIDATES);
    if (
      effective.mode === "configured" &&
      typeof effective.callbackUri === "string"
    ) {
      candidateSet.add(effective.callbackUri.split(/[?#]/, 1)[0]);
    }
    for (const raw of extractStringLiterals(intentCandidate.code)) {
      const normalized = raw.trim().split(/[?#]/, 1)[0];
      if (
        /^drtspassenger:\/\//.test(normalized) &&
        normalized !== PAYMENT_RETURN_URI
      ) {
        candidateSet.add(normalized);
      }
    }
    const matchingCallbacks = [];
    for (const candidate of candidateSet) {
      try {
        const warm = intentCandidate.fn({ path: candidate, initial: false });
        const cold = intentCandidate.fn({ path: candidate, initial: true });
        const unrelated = intentCandidate.fn({
          path: "drtspassenger://unrelated/path",
          initial: false,
        });
        if (
          warm === "" &&
          cold === "/" &&
          unrelated === "drtspassenger://unrelated/path"
        ) {
          matchingCallbacks.push(candidate);
        }
      } catch {
        // Not a usable callback literal
      }
    }
    nativeIntentCallbackMatches =
      matchingCallbacks.length === 1 &&
      sha256Text(matchingCallbacks[0]) === expected.callbackUriSha256;
  }

  return buildVerdictFromMatches({
    expectedMode: expected.mode,
    bundleFormat: "metro-js",
    hermesBytecodeVersion: null,
    modeMatches,
    apiBaseUrlMatches,
    oauthCallbackUriMatches,
    nativeIntentChecked,
    nativeIntentCallbackMatches,
  });
}

function buildVerdictFromMatches({
  expectedMode,
  bundleFormat,
  hermesBytecodeVersion,
  modeMatches,
  apiBaseUrlMatches,
  oauthCallbackUriMatches,
  nativeIntentChecked,
  nativeIntentCallbackMatches,
}) {
  const checks = {
    configReaderLocated: true,
    uninlinedEnvAbsent: true,
    effectiveConfigValid: true,
    modeMatches,
    apiBaseUrlMatches,
    oauthCallbackUriMatches,
    nativeIntentChecked,
    nativeIntentCallbackMatches,
  };
  const isVerified =
    expectedMode === "demo"
      ? modeMatches === true
      : modeMatches === true &&
        apiBaseUrlMatches === true &&
        oauthCallbackUriMatches === true &&
        nativeIntentChecked === true &&
        nativeIntentCallbackMatches === true;
  if (isVerified) {
    return {
      status: "verified",
      reason: null,
      bundleFormat,
      hermesBytecodeVersion,
      checks,
    };
  }
  let reason = "bundled_connection_mismatch";
  if (!modeMatches) {
    reason = "bundled_mode_mismatch";
  } else if (apiBaseUrlMatches === false && oauthCallbackUriMatches === true) {
    reason = "bundled_api_base_url_mismatch";
  } else if (apiBaseUrlMatches === true && oauthCallbackUriMatches === false) {
    reason = "bundled_oauth_callback_uri_mismatch";
  } else if (
    apiBaseUrlMatches === true &&
    oauthCallbackUriMatches === true &&
    nativeIntentChecked &&
    nativeIntentCallbackMatches === false
  ) {
    reason = "native_intent_callback_mismatch";
  }
  return {
    status: "mismatch",
    reason,
    bundleFormat,
    hermesBytecodeVersion,
    checks,
  };
}

function emptyChecks(overrides = {}) {
  return {
    artifactDownloaded: false,
    configReaderLocated: null,
    uninlinedEnvAbsent: null,
    effectiveConfigValid: null,
    modeMatches: null,
    apiBaseUrlMatches: null,
    oauthCallbackUriMatches: null,
    nativeIntentChecked: false,
    nativeIntentCallbackMatches: null,
    ...overrides,
  };
}

export function verifyBundledConnectionArtifact({
  artifactPath,
  platform,
  profile,
  expected = null,
  gitCommitHash = null,
  expectedGitCommitHash = null,
  artifactDownloaded = true,
  expectedArtifactSha256 = null,
  expectedArtifactBytes = null,
}) {
  const baseResult = ({
    status,
    reason,
    artifactBytes = null,
    artifactSha256 = null,
    archiveFormat = null,
    entryPath = null,
    bundleFormat = null,
    hermesBytecodeVersion = null,
    bundleBytes = null,
    bundleSha256 = null,
    checks = {},
  }) => {
    const verified = status === "verified";
    return {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      parentTaskId: PARENT_TASK_ID,
      status,
      verified,
      acceptanceGapRetained: !verified,
      reason,
      binding: {
        platform: platform ?? null,
        buildProfile: profile ?? null,
        gitCommitHash: gitCommitHash ?? null,
        artifactBytes,
        artifactSha256,
      },
      bundle: {
        archiveFormat,
        entryPath,
        bundleFormat,
        hermesBytecodeVersion,
        bundleBytes,
        bundleSha256,
      },
      checks: emptyChecks(checks),
    };
  };

  if (!artifactDownloaded || !artifactPath || !existsSync(artifactPath)) {
    return baseResult({
      status: "unknown",
      reason: "artifact_not_downloaded",
      checks: { artifactDownloaded: false },
    });
  }

  let artifactBuffer;
  try {
    artifactBuffer = readFileSync(artifactPath);
  } catch {
    return baseResult({
      status: "unknown",
      reason: "artifact_not_downloaded",
      checks: { artifactDownloaded: false },
    });
  }

  const artifactBytes = artifactBuffer.length;
  const artifactSha256 = sha256Buffer(artifactBuffer);

  if (
    (expectedArtifactSha256 !== null &&
      expectedArtifactSha256 !== artifactSha256) ||
    (expectedArtifactBytes !== null && expectedArtifactBytes !== artifactBytes)
  ) {
    return baseResult({
      status: "unknown",
      reason: "artifact_hash_mismatch",
      artifactBytes,
      artifactSha256,
      checks: { artifactDownloaded: true },
    });
  }

  if (!isValidCommitSha(gitCommitHash)) {
    return baseResult({
      status: "unknown",
      reason: "receipt_commit_missing",
      artifactBytes,
      artifactSha256,
      checks: { artifactDownloaded: true },
    });
  }

  if (
    expectedGitCommitHash != null &&
    String(expectedGitCommitHash).trim() !== ""
  ) {
    const trimmedExpected = String(expectedGitCommitHash).trim();
    if (
      !isValidCommitSha(trimmedExpected) ||
      gitCommitHash.trim().toLowerCase() !== trimmedExpected.toLowerCase()
    ) {
      return baseResult({
        status: "unknown",
        reason: "receipt_commit_mismatch",
        artifactBytes,
        artifactSha256,
        checks: { artifactDownloaded: true },
      });
    }
  }

  const normalizedExpected = normalizeExpectedRecord(expected, profile);
  if (!normalizedExpected.ok) {
    return baseResult({
      status: "unknown",
      reason: normalizedExpected.reason,
      artifactBytes,
      artifactSha256,
      checks: { artifactDownloaded: true },
    });
  }

  const extracted = extractPlatformBundle(artifactBuffer, platform);
  if (!extracted.ok) {
    return baseResult({
      status: "unknown",
      reason: extracted.reason,
      artifactBytes,
      artifactSha256,
      archiveFormat: extracted.archiveFormat ?? null,
      checks: { artifactDownloaded: true },
    });
  }

  const { archiveFormat, entryPath, bundleBuffer } = extracted;
  const bundleBytes = bundleBuffer.length;
  const bundleSha256 = sha256Buffer(bundleBuffer);
  const isHermes =
    bundleBuffer.length >= 8 &&
    bundleBuffer.subarray(0, 8).equals(HERMES_MAGIC);

  const inspected = isHermes
    ? inspectHermesBundle(bundleBuffer, normalizedExpected.expected)
    : inspectMetroJsBundle(bundleBuffer, normalizedExpected.expected);

  return baseResult({
    status: inspected.status,
    reason: inspected.reason,
    artifactBytes,
    artifactSha256,
    archiveFormat,
    entryPath,
    bundleFormat: inspected.bundleFormat,
    hermesBytecodeVersion: inspected.hermesBytecodeVersion,
    bundleBytes,
    bundleSha256,
    checks: {
      artifactDownloaded: true,
      ...inspected.checks,
    },
  });
}

export function updateBuildReceiptWithConnectionReadback({
  receiptPath,
  artifactPath,
  platform,
  profile,
  expectedFilePath = null,
  expectedGitCommitHash = null,
  artifactDownloaded = true,
}) {
  const existing = JSON.parse(readFileSync(receiptPath, "utf8"));
  const normalizedExpectedCommit =
    typeof expectedGitCommitHash === "string" && expectedGitCommitHash.trim()
      ? expectedGitCommitHash.trim()
      : null;

  const makeUnknownReceiptReadback = (reason) => ({
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    parentTaskId: PARENT_TASK_ID,
    status: "unknown",
    verified: false,
    acceptanceGapRetained: true,
    reason,
    binding: {
      platform: platform ?? null,
      buildProfile: profile ?? null,
      gitCommitHash: existing.gitCommitHash ?? null,
      artifactBytes: existing.artifact?.bytes ?? null,
      artifactSha256: existing.artifact?.sha256 ?? null,
    },
    bundle: {
      archiveFormat: null,
      entryPath: null,
      bundleFormat: null,
      hermesBytecodeVersion: null,
      bundleBytes: null,
      bundleSha256: null,
    },
    checks: emptyChecks({ artifactDownloaded }),
  });

  let bindingError = null;
  if (artifactDownloaded) {
    if (typeof existing.platform !== "string" || !existing.platform.trim()) {
      bindingError = "receipt_platform_missing";
    } else if (
      existing.platform.trim().toLowerCase() !==
      String(platform ?? "")
        .trim()
        .toLowerCase()
    ) {
      bindingError = "receipt_platform_mismatch";
    } else if (
      typeof existing.buildProfile !== "string" ||
      !existing.buildProfile.trim()
    ) {
      bindingError = "receipt_profile_missing";
    } else if (existing.buildProfile.trim() !== String(profile ?? "").trim()) {
      bindingError = "receipt_profile_mismatch";
    } else if (!isValidCommitSha(existing.gitCommitHash)) {
      bindingError = "receipt_commit_missing";
    } else if (
      normalizedExpectedCommit &&
      (!isValidCommitSha(normalizedExpectedCommit) ||
        existing.gitCommitHash.trim().toLowerCase() !==
          normalizedExpectedCommit.toLowerCase())
    ) {
      bindingError = "receipt_commit_mismatch";
    } else if (
      !isValidSha256Hex(existing.artifact?.sha256) ||
      typeof existing.artifact?.bytes !== "number" ||
      !Number.isInteger(existing.artifact.bytes) ||
      existing.artifact.bytes < 0
    ) {
      bindingError = "receipt_artifact_hash_missing";
    }
  }

  let expected = null;
  let expectedReadError = null;
  if (!bindingError && expectedFilePath) {
    if (!existsSync(expectedFilePath)) {
      expectedReadError = "expected_connection_missing";
    } else {
      try {
        expected = JSON.parse(readFileSync(expectedFilePath, "utf8"));
      } catch {
        expectedReadError = "expected_connection_invalid";
      }
    }
  }

  let connectionReadback;
  if (bindingError) {
    connectionReadback = makeUnknownReceiptReadback(bindingError);
  } else if (expectedReadError) {
    connectionReadback = makeUnknownReceiptReadback(expectedReadError);
  } else {
    connectionReadback = verifyBundledConnectionArtifact({
      artifactPath,
      platform,
      profile,
      expected,
      gitCommitHash: existing.gitCommitHash ?? null,
      expectedGitCommitHash: normalizedExpectedCommit,
      artifactDownloaded,
      expectedArtifactSha256: artifactDownloaded
        ? existing.artifact.sha256
        : null,
      expectedArtifactBytes: artifactDownloaded
        ? existing.artifact.bytes
        : null,
    });
  }

  const updated = {
    ...existing,
    connectionReadback,
  };
  writeJsonAtomic(receiptPath, updated);
  return connectionReadback;
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--capture-expected") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args.captureExpectedPath = next;
        i += 1;
      } else {
        args.captureExpectedPath =
          process.env.PASSENGER_EXPECTED_CONNECTION_FILE ?? "";
      }
    } else if (token === "--receipt") {
      args.receiptPath = argv[++i];
    } else if (token === "--artifact") {
      args.artifactPath = argv[++i];
    } else if (token === "--platform") {
      args.platform = argv[++i];
    } else if (token === "--profile") {
      args.profile = argv[++i];
    } else if (token === "--expected-file") {
      args.expectedFilePath = argv[++i];
    } else if (token === "--commit") {
      args.commit = argv[++i];
    } else if (token === "--artifact-downloaded") {
      args.artifactDownloaded = argv[++i];
    } else if (token === "--non-interactive") {
      // Accepted for parity with eas env:exec invocation flags.
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.captureExpectedPath !== undefined) {
    if (!args.captureExpectedPath) {
      throw new Error("Missing expected connection output file path.");
    }
    const profile = process.env.EAS_BUILD_PROFILE;
    if (!profile) {
      throw new Error("Missing EAS_BUILD_PROFILE.");
    }
    captureExpectedConnection({
      profile,
      env: process.env,
      outputPath: args.captureExpectedPath,
    });
    return;
  }

  if (!args.receiptPath || !args.platform || !args.profile) {
    throw new Error(
      "Required arguments: --receipt <path> --platform <ios|android> --profile <profile>.",
    );
  }
  const artifactDownloaded =
    args.artifactDownloaded === undefined
      ? true
      : args.artifactDownloaded === "true";

  const readback = updateBuildReceiptWithConnectionReadback({
    receiptPath: args.receiptPath,
    artifactPath: args.artifactPath ?? "",
    platform: args.platform,
    profile: args.profile,
    expectedFilePath: args.expectedFilePath ?? null,
    expectedGitCommitHash: args.commit ? args.commit : null,
    artifactDownloaded,
  });

  const lines = [
    `connection_readback_status=${readback.status}`,
    `connection_readback_verified=${readback.verified}`,
    `connection_readback_reason=${readback.reason ?? ""}`,
    `connection_readback_bundle_format=${readback.bundle.bundleFormat ?? ""}`,
    `connection_readback_bundle_sha256=${readback.bundle.bundleSha256 ?? ""}`,
    `connection_readback_mode_matches=${readback.checks.modeMatches ?? ""}`,
    `connection_readback_api_base_url_matches=${readback.checks.apiBaseUrlMatches ?? ""}`,
    `connection_readback_oauth_callback_uri_matches=${readback.checks.oauthCallbackUriMatches ?? ""}`,
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  if (!readback.verified) process.exitCode = 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`Error: ${err?.message ?? String(err)}\n`);
    process.exit(1);
  }
}
