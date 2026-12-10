/**
 * Local storage for the API key of an account created with psyke_create_account.
 *
 * Safety properties kept by this file:
 * - The file is created with mode 0600 in a directory created with mode 0700,
 *   through a temp file that is moved into place, so a half-written file never exists.
 * - An existing credentials file is never replaced: it may hold the only copy of a key.
 * - A file that is a symlink, is not a regular file, belongs to another user or is
 *   readable by group or others is refused (POSIX; Windows has no such mode bits).
 * - No error raised here ever contains the key or any other file content.
 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describeKeyProblem } from "./client.js";

export const CREDENTIALS_ENV = "PSYKE_CREDENTIALS_FILE";
const MAX_CREDENTIALS_BYTES = 16 * 1024;
const POSIX = process.platform !== "win32";

export interface StoredCredentials {
  api_key: string;
  account_id: string;
  key_prefix: string;
  /** ISO 8601 time the account was created. */
  created_at: string;
  /** The API base URL the key was issued by. The key is never sent anywhere else. */
  base_url: string;
}

export class CredentialsError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CredentialsError";
    this.code = code;
  }
}

function errno(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "EIO";
}

/** PSYKE_CREDENTIALS_FILE when set (absolute path), otherwise ~/.psyke/credentials.json. */
export function resolveCredentialsPath(env: Record<string, string | undefined>, homeDir?: string): string {
  const override = (env[CREDENTIALS_ENV] ?? "").trim();
  if (override !== "") {
    if (override.includes("\0") || !path.isAbsolute(override)) {
      throw new CredentialsError("CREDENTIALS_PATH_INVALID", `${CREDENTIALS_ENV} must be an absolute path (no "~", no relative paths).`);
    }
    return path.resolve(override);
  }
  const home = homeDir ?? os.homedir();
  if (!home || !path.isAbsolute(home)) {
    throw new CredentialsError("CREDENTIALS_PATH_INVALID", `The home directory could not be determined. Set ${CREDENTIALS_ENV} to an absolute path.`);
  }
  return path.join(home, ".psyke", "credentials.json");
}

/** True when anything at all exists at the path (file, symlink, directory), without following it. */
export async function credentialsPathExists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return false;
    throw new CredentialsError("CREDENTIALS_FILE_UNREADABLE", `The credentials file ${file} could not be checked (${errno(error)}).`);
  }
}

/**
 * Reads the credentials file. Returns null when there is none. Throws a
 * CredentialsError when a file exists but must not or cannot be used.
 */
export async function readCredentials(file: string): Promise<StoredCredentials | null> {
  let handle: fs.FileHandle;
  try {
    const before = await fs.lstat(file);
    if (before.isSymbolicLink()) {
      throw new CredentialsError("CREDENTIALS_FILE_UNSAFE", `The credentials file ${file} is a symbolic link and was not read. Replace it with a regular file (chmod 600).`);
    }
    if (!before.isFile()) {
      throw new CredentialsError("CREDENTIALS_FILE_UNSAFE", `The credentials path ${file} is not a regular file and was not read.`);
    }
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error instanceof CredentialsError) throw error;
    if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return null;
    if (errno(error) === "ELOOP") {
      throw new CredentialsError("CREDENTIALS_FILE_UNSAFE", `The credentials file ${file} is a symbolic link and was not read. Replace it with a regular file (chmod 600).`);
    }
    throw new CredentialsError("CREDENTIALS_FILE_UNREADABLE", `The credentials file ${file} could not be opened (${errno(error)}).`);
  }
  let text: string;
  try {
    // Checked on the open handle, so the file that is read is the file that was checked.
    const stat = await handle.stat();
    if (!stat.isFile()) throw new CredentialsError("CREDENTIALS_FILE_UNSAFE", `The credentials path ${file} is not a regular file and was not read.`);
    if (POSIX) {
      if ((stat.mode & 0o077) !== 0) {
        throw new CredentialsError(
          "CREDENTIALS_FILE_PERMISSIONS",
          `The credentials file ${file} is readable by other users (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")}) and was not read. ` +
            `Run: chmod 600 "${file}" and call the tool again. If someone else may have read the file, treat the key as exposed.`,
        );
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && stat.uid !== uid) {
        throw new CredentialsError("CREDENTIALS_FILE_UNSAFE", `The credentials file ${file} belongs to another user and was not read.`);
      }
    }
    if (stat.size > MAX_CREDENTIALS_BYTES) throw new CredentialsError("CREDENTIALS_FILE_INVALID", `The credentials file ${file} is not a PSYKE credentials file (too large).`);
    const buffer = Buffer.alloc(MAX_CREDENTIALS_BYTES);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    text = buffer.subarray(0, length).toString("utf8");
  } catch (error) {
    if (error instanceof CredentialsError) throw error;
    throw new CredentialsError("CREDENTIALS_FILE_UNREADABLE", `The credentials file ${file} could not be read (${errno(error)}).`);
  } finally {
    await handle.close().catch(() => undefined);
  }

  const invalid = (): CredentialsError =>
    new CredentialsError(
      "CREDENTIALS_FILE_INVALID",
      `The credentials file ${file} is not a valid PSYKE credentials file. It was left untouched. Restore it from a backup, or move it away to start over.`,
    );
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid();
  const record = body as Record<string, unknown>;
  if (typeof record.api_key !== "string" || describeKeyProblem(record.api_key) !== null) throw invalid();
  if (typeof record.base_url !== "string" || record.base_url === "") throw invalid();
  return {
    api_key: record.api_key,
    account_id: typeof record.account_id === "string" ? record.account_id : "",
    key_prefix: typeof record.key_prefix === "string" ? record.key_prefix : "",
    created_at: typeof record.created_at === "string" ? record.created_at : "",
    base_url: record.base_url,
  };
}

function serialize(credentials: StoredCredentials): string {
  return `${JSON.stringify(
    {
      api_key: credentials.api_key,
      account_id: credentials.account_id,
      key_prefix: credentials.key_prefix,
      created_at: credentials.created_at,
      base_url: credentials.base_url,
    },
    null,
    2,
  )}\n`;
}

async function writeAll(handle: fs.FileHandle, text: string): Promise<void> {
  const bytes = Buffer.from(text, "utf8");
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written);
    written += bytesWritten;
  }
  await handle.sync().catch(() => undefined);
}

export interface CredentialsReservation {
  readonly file: string;
  /** Writes the credentials and moves them into place. Throws without ever replacing an existing file. */
  commit(credentials: StoredCredentials): Promise<void>;
  /** Removes the temp file. Safe to call more than once and after commit. */
  abort(): Promise<void>;
}

/**
 * Prepares the credentials file before an account is created: makes the
 * directory (0700 when it is created here) and opens a 0600 temp file in it.
 * A machine that cannot store the key is therefore found out before the
 * server issues one.
 */
export async function reserveCredentialsFile(file: string): Promise<CredentialsReservation> {
  const directory = path.dirname(file);
  let tempPath: string;
  let handle: fs.FileHandle | undefined;
  try {
    const created = await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    // mkdir applies the umask and gives intermediate directories default modes; the one that holds the key is set explicitly.
    if (created !== undefined && POSIX) await fs.chmod(directory, 0o700);
    tempPath = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
    handle = await fs.open(tempPath, "wx", 0o600);
  } catch (error) {
    throw new CredentialsError(
      "CREDENTIALS_NOT_WRITABLE",
      `The credentials file ${file} cannot be created (${errno(error)}). Nothing was requested and no account was created. ` +
        `Make the directory writable or set ${CREDENTIALS_ENV} to another absolute path.`,
    );
  }
  let finished = false;
  const cleanup = async (): Promise<void> => {
    if (handle) {
      await handle.close().catch(() => undefined);
      handle = undefined;
    }
    await fs.unlink(tempPath).catch(() => undefined);
  };
  return {
    file,
    async commit(credentials) {
      if (finished || !handle) throw new CredentialsError("CREDENTIALS_WRITE_FAILED", "The credentials file was already written or released.");
      finished = true;
      try {
        if (POSIX) await handle.chmod(0o600);
        await writeAll(handle, serialize(credentials));
        await handle.close();
        handle = undefined;
        try {
          // link() fails with EEXIST instead of replacing, so a credentials file that appeared in the meantime survives.
          await fs.link(tempPath, file);
        } catch (error) {
          if (errno(error) === "EEXIST") throw error;
          // File systems without hard links: rename, after checking that nothing is there.
          if (await credentialsPathExists(file)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
          await fs.rename(tempPath, file);
        }
      } catch (error) {
        await cleanup();
        if (errno(error) === "EEXIST") {
          throw new CredentialsError("CREDENTIALS_FILE_EXISTS", `A credentials file already exists at ${file}. It was not replaced.`);
        }
        throw new CredentialsError("CREDENTIALS_WRITE_FAILED", `The credentials file ${file} could not be written (${errno(error)}).`);
      }
      await cleanup();
    },
    async abort() {
      finished = true;
      await cleanup();
    },
  };
}

/** Last resort when the credentials file cannot be written: a new 0600 file in the OS temp directory. Returns its path. */
export async function writeFallbackCredentials(credentials: StoredCredentials, tmpDir?: string): Promise<string> {
  const target = path.join(tmpDir ?? os.tmpdir(), `psyke-credentials-${randomUUID()}.json`);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(target, "wx", 0o600);
    if (POSIX) await handle.chmod(0o600);
    await writeAll(handle, serialize(credentials));
    await handle.close();
    handle = undefined;
    return target;
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
      await fs.unlink(target).catch(() => undefined);
    }
    throw new CredentialsError("CREDENTIALS_WRITE_FAILED", `The fallback credentials file could not be written (${errno(error)}).`);
  }
}
