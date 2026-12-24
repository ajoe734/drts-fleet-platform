import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { generateConfig, validateConfig } from "./config.mjs";

// Characters with no meaning to the Asterisk config parser or Basic auth.
// Anything else is refused, never escaped or trimmed into a different value.
const safePassword = /^[A-Za-z0-9._~+/=-]{1,128}$/;

function requireMode(stat, mode) {
  if ((stat.mode & 0o777) !== mode) {
    throw new Error("Unexpected staging mode");
  }
}

function requireParent(path) {
  const parent = dirname(path);
  if (realpathSync(parent) !== parent) {
    throw new Error("Redirected staging directory");
  }
}

function createDirectory(path, mode) {
  requireParent(path);
  mkdirSync(path, { mode });
  requireMode(lstatSync(path), mode);
}

function createFile(path, text, mode) {
  requireParent(path);
  // Exclusive creation also refuses a symbolic link, even a dangling one.
  const fd = openSync(path, "wx", mode);
  try {
    try {
      requireMode(fstatSync(fd), mode);
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
}

// The runner owns the stage exclusively from package preflight to PBX start.
export function applyConfig(root) {
  const checked = validateConfig(root, generateConfig(root));
  const { file: secretFile, section, key, env } = checked.runnerOnly;
  const password = process.env[env];
  if (password === undefined || !safePassword.test(password)) {
    throw new Error(`Missing or unsafe ${env}`);
  }
  const parts = checked.templates[secretFile].split(`[${section}]\n`);
  if (parts.length !== 2) {
    throw new Error("Unexpected credential section");
  }
  const secretText = parts.join(`[${section}]\n${key}=${password}\n`);

  const files = Object.keys(checked.templates);
  try {
    for (const dir of checked.createDirectories) {
      createDirectory(`${root}/${dir}`, checked.directoryMode);
    }
    // The credential goes last, so no other failure can leave it behind.
    for (const file of files.filter((name) => name !== secretFile)) {
      createFile(`${root}/${file}`, checked.templates[file], checked.fileMode);
    }
    createFile(`${root}/${secretFile}`, secretText, checked.fileMode);
  } catch (error) {
    // Drop the original error: only its code or our own fixed text is safe.
    throw new Error(
      `Incomplete staging, discard it: ${error.code ?? error.message}`,
    );
  }
  return {
    root,
    directories: checked.createDirectories,
    files,
    hosted: "not_run",
  };
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) {
      throw new Error("Expected STAGING_ROOT");
    }
    console.log(JSON.stringify(applyConfig(process.argv[2])));
  } catch (error) {
    console.error(
      error.code ? `Filesystem error: ${error.code}` : error.message,
    );
    process.exitCode = 1;
  }
}
