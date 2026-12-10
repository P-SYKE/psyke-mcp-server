/**
 * MCP tool registration for psyke-mcp-server.
 *
 * Safety properties kept by this file:
 * - psyke_submit_verification only sends POST /orders when `confirm_charge`
 *   is exactly `true`; otherwise it returns a dry-run estimate.
 * - psyke_get_result never returns more than 200 preview rows and writes the
 *   full file only to an explicit, validated `output_path`.
 * - psyke_create_account and psyke_create_topup only send their POST when
 *   `confirm_create` is exactly `true`; otherwise they explain and create nothing.
 * - The API key of a created account goes to the credentials file and nowhere
 *   else: it is never part of a tool result, an error or a log line.
 * - A saved key is only sent to the API base URL it was issued by.
 * - Every piece of text that leaves a tool is passed through the key redactor.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  FALLBACK_AS_OF,
  FALLBACK_SERVICES,
  INDICATIVE_MIN_TOPUP_USD,
  INDICATIVE_NOTICE,
  LINKS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_UPLOAD_BYTES,
  MIN_ORDER_NUMBERS,
  NO_KEY_MESSAGE,
  findFallbackService,
  formatUsd,
} from "./catalog.js";
import type { ServiceInfo } from "./catalog.js";
import { PsykeApiError, PsykeClient, isValidIdempotencyKey, isValidOrderId, isValidTopupId, redactSecrets, resolveBaseUrl } from "./client.js";
import type { CountryInfo, FetchLike } from "./client.js";
import { CREDENTIALS_ENV, CredentialsError, readCredentials, reserveCredentialsFile, resolveCredentialsPath, writeFallbackCredentials } from "./credentials.js";
import type { CredentialsReservation, StoredCredentials } from "./credentials.js";
import { ORDER_COUNTRY_RULES, formatE164, normalizeForOrder, toSupportedCountry } from "./e164.js";

export const SERVER_NAME = "psyke-mcp-server";

export const DEFAULT_PREVIEW_ROWS = 50;
export const MAX_PREVIEW_ROWS = 200;
const MAX_NUMBERS_PER_CALL = 200_000;
const MAX_INVALID_EXAMPLES = 100;
const MAX_PREVIEW_LINE_CHARS = 4000;
const MAX_PREVIEW_CELL_CHARS = 200;
const MAX_PREVIEW_COLUMNS = 50;
/** Upper bound for the whole preview, in characters of JSON. */
export const MAX_PREVIEW_TOTAL_CHARS = 40_000;
/** A quoted cell longer than this is treated as an unbalanced quote. */
const MAX_QUOTED_RECORD_CHARS = 100_000;
const OUTPUT_EXTENSIONS = new Set([".csv", ".tsv", ".txt"]);

export interface ServerDeps {
  /** Environment to read PSYKE_API_KEY, PSYKE_API_BASE_URL and PSYKE_CREDENTIALS_FILE from. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Home directory for the default credentials file (~/.psyke/credentials.json). Defaults to os.homedir(). */
  homeDir?: string;
  /** Directory for the fallback credentials file when the normal one cannot be written. Defaults to os.tmpdir(). */
  tmpDir?: string;
  /** fetch implementation (tests inject a mock). Defaults to the global fetch. */
  fetch?: FetchLike;
  version?: string;
  timeouts?: { timeoutMs?: number; uploadTimeoutMs?: number; downloadTimeoutMs?: number };
}

class ToolInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolInputError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Upstream error mapping
// ---------------------------------------------------------------------------

const RESULT_UNAVAILABLE_HINT =
  "The order completed but its result cannot be served. Retrying or polling will not help; contact PSYKE support with the order_id.";

/** Where the key of the current call came from, for hints that tell the user what to fix. */
interface KeyOrigin {
  source: "env" | "file" | "session";
  file?: string;
}

/** A tool's own hint for an upstream error; undefined falls back to the general hint. */
type HintOverride = (error: PsykeApiError) => string | undefined;

function hintFor(error: PsykeApiError, origin?: KeyOrigin): string {
  if (error.status === 401) {
    if (origin?.source === "file" && origin.file) {
      return (
        `The API key saved in ${origin.file} was rejected. The key may have been revoked or replaced, or the file may be damaged. PSYKE cannot send a key again. ` +
        `If this account was linked to a web account, sign in at https://p-syke.com/, create a replacement key there and set it as PSYKE_API_KEY in this MCP server's configuration ` +
        "(PSYKE_API_KEY takes precedence over the file; restart the server after setting it), or move the credentials file away once it is no longer needed. " +
        "If the account was never linked, it cannot be recovered: move the credentials file away and call psyke_create_account for a new, separate account. " +
        `See ${LINKS.product} and ${LINKS.docs}.`
      );
    }
    return `The API key was rejected. Check PSYKE_API_KEY in this MCP server's configuration. See ${LINKS.product} and ${LINKS.docs}.`;
  }
  switch (error.code) {
    case "MIN_NUMBERS":
      return `An order needs at least ${MIN_ORDER_NUMBERS} valid, unique numbers. Nothing was charged.`;
    case "UNKNOWN_SERVICE":
      return "Use a code from psyke_list_services. Nothing was charged.";
    case "UNKNOWN_COUNTRY":
      return "Use a code from psyke_list_countries. Nothing was charged.";
    case "FILE_TOO_LARGE":
      return "The number list must be at most 20 MB. Split it into several orders. Nothing was charged.";
    case "VALIDATION_ERROR":
      return "The request was rejected as malformed. Nothing was charged.";
    case "INSUFFICIENT_BALANCE":
      return "The wallet balance does not cover this order. Nothing was charged. Top up (psyke_create_topup), then submit again.";
    case "NOT_QUEUEABLE":
      return "The order could not be queued. Check psyke_get_balance before trying again.";
    case "NOT_FOUND":
      return "No order with this id exists for this API key. Use the order_id returned by psyke_submit_verification.";
    case "NOT_READY":
      // Some API versions answer NOT_READY "Result not available." for an order that is completed but has no result payload.
      if (/not available/i.test(error.message)) return RESULT_UNAVAILABLE_HINT;
      return "The order has not completed yet. Poll psyke_get_order every 30 to 60 seconds and fetch the result once status is completed.";
    case "RESULT_UNAVAILABLE":
      return RESULT_UNAVAILABLE_HINT;
    case "OUTPUT_WRITE_FAILED":
      return "Writing to output_path failed on this machine (disk full or not writable). The API was reachable. Free up space or choose another output_path, then call again.";
    case "ORDER_REF_CONFLICT":
      return "A unique order id could not be allocated and nothing was charged. Submit again with the same idempotency_key.";
    case "IP_ACCOUNT_LIMIT":
      return `Too many accounts were created from this network address, so no account was created. Use the account you already have, or wait: the limit counts the last 24 hours, so do not keep retrying. Or create an account and a key on the website: ${LINKS.product}`;
    case "DAILY_ACCOUNT_CAP":
      return `The daily limit for accounts created this way is reached, so no account was created. Try again tomorrow, or create an account and a key on the website now: ${LINKS.product}`;
    case "ACCOUNT_UNAVAILABLE":
      return `The account could not be created right now. Try again in a minute, or create an account and a key on the website: ${LINKS.product}`;
    case "AMOUNT_TOO_LOW":
      return "The amount is below the minimum top-up (min_topup_usd). No invoice was created and no money moved. Choose a larger usd_amount.";
    case "AMOUNT_TOO_HIGH":
      return "The amount is above the maximum top-up (max_topup_usd). No invoice was created and no money moved. Choose a smaller usd_amount.";
    case "UNSUPPORTED_CURRENCY":
      return "This pay_currency is not accepted. Use one of supported_pay_currencies. No invoice was created and no money moved.";
    case "TOO_MANY_OPEN_TOPUPS":
      return (
        "No new invoice was created and no money moved. Either this account has too many unpaid top-ups (the limit counts the last hour and the last 24 hours), " +
        "or another top-up request for this account is still in progress. Do not keep creating invoices: an invoice cannot be cancelled, and each unpaid one counts against the limit. " +
        "Pay one of the existing invoices (psyke_get_topup with its topup_id shows the address and amount again), or wait until the unpaid ones are older than the limit window (up to 24 hours). " +
        "Create top-ups one at a time."
      );
    case "PAYMENT_REJECTED":
      return "The payment provider refused this currency and amount, often because the amount is too small for that coin. No invoice was created and no money moved. Try a larger usd_amount or another pay_currency.";
    case "PAYMENT_UNAVAILABLE":
      return "The payment provider could not create the invoice right now. No money moved. Try again in a minute.";
    case "QUOTE_UNAVAILABLE":
      return "The payment provider could not give a quote right now. Nothing was created. Try again in a minute.";
    case "NOT_INSTANT_ACCOUNT":
      return "This API key belongs to an account that was created on the website, so it is already managed by its web login at https://p-syke.com/. Only accounts created with psyke_create_account can be linked this way.";
    case "ALREADY_LINKED":
      return (
        `This account is already linked to a web account, so no link was created and nothing changed. An account links once, to one web user, and no further link can be issued. ` +
        `The user signs in at https://p-syke.com/ to manage the account. The API key in use keeps working.`
      );
    case "LINK_KEY_NOT_ALLOWED":
      return (
        "No link was created. Only the API key that psyke_create_account originally saved for this account can request a link. " +
        "The key in use is another key of the same account, for example one created on the website or a replacement key" +
        (origin?.source === "env"
          ? " (it comes from PSYKE_API_KEY). If the original key is still in the credentials file, remove PSYKE_API_KEY from this MCP server's configuration, restart and call again. "
          : ". ") +
        `If the account is already managed from the website, sign in at https://p-syke.com/ instead.`
      );
    case "TIMEOUT":
      return "The request timed out. Try again later.";
    case "NETWORK_ERROR":
      return "The PSYKE API could not be reached. Check the network connection and PSYKE_API_BASE_URL.";
    case "INVALID_BASE_URL":
    case "INVALID_API_KEY_FORMAT":
      return "Fix this MCP server's environment configuration and restart the client.";
    default:
      if (error.status === 429) {
        return error.retryAfterSeconds !== undefined
          ? `Rate limited. Wait at least ${error.retryAfterSeconds} seconds before calling again.`
          : "Rate limited. Wait before calling again.";
      }
      return error.status >= 500 ? "The PSYKE API had a server error. Try again later." : "See the API reference at " + LINKS.docs + ".";
  }
}

function errorPayload(error: PsykeApiError, origin?: KeyOrigin, override?: HintOverride): Record<string, unknown> {
  return {
    code: error.code,
    http_status: error.status || null,
    message: error.message,
    retry_after_seconds: error.retryAfterSeconds ?? null,
    ...(error.details ?? {}),
    hint: override?.(error) ?? hintFor(error, origin),
  };
}

// ---------------------------------------------------------------------------
// Instant start helpers
// ---------------------------------------------------------------------------

const RECOVERY_WARNING =
  "The API key is stored only in the credentials file on this machine. PSYKE keeps no copy it can send again, so if that file is lost " +
  "the account and its balance cannot be reached any more, unless the account was linked to a web account first. " +
  "Link it with psyke_link_web_account, ideally before topping up. Linking works once, to one web account, and only with this original key.";

/** A top-up amount as the API wants it: a positive USD amount with at most 2 decimal places. */
function usdAmountString(amount: number): string {
  const cents = Math.round(amount * 100);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - cents) > 1e-6 || cents < 1) {
    throw new ToolInputError("VALIDATION_ERROR", "usd_amount must be a positive USD amount with at most 2 decimal places, for example 15 or 25.50. Nothing was requested.");
  }
  return (cents / 100).toFixed(2);
}

function payCurrencyCode(raw: string): string {
  const code = raw.trim().toLowerCase();
  if (!/^[a-z0-9]{2,32}$/.test(code)) {
    throw new ToolInputError("VALIDATION_ERROR", "pay_currency must be a currency code such as usdttrc20 (letters and digits only). Nothing was requested.");
  }
  return code;
}

/** The part of a key that may be shown: the server's key_prefix, only when it really is a short prefix of the key. */
function displayKeyPrefix(key: string, prefix: string): string | null {
  if (prefix.length >= 4 && prefix.length <= 16 && key.startsWith(prefix) && key.length - prefix.length >= 16) return prefix;
  return key.length >= 32 ? key.slice(0, 12) : null;
}

const TOPUP_IN_PROGRESS = new Set(["confirming", "confirmed", "sending", "finished"]);
const TOPUP_ENDED = new Set(["failed", "refunded", "expired", "canceled"]);
const TOPUP_POLL_NOTE =
  "Poll every 30 to 60 seconds. The payment provider is asked at most once every 5 seconds per top-up, so polling faster returns the same stored answer.";

// ---------------------------------------------------------------------------
// Local file helpers
// ---------------------------------------------------------------------------

function assertPlainAbsolutePath(value: string, field: string): string {
  if (value.includes("\0")) throw new ToolInputError("INVALID_PATH", `${field} contains a NUL character.`);
  if (!path.isAbsolute(value)) {
    throw new ToolInputError("INVALID_PATH", `${field} must be an absolute path (no "~", no relative paths).`);
  }
  const segments = value.split(/[\\/]+/);
  if (segments.includes("..") || segments.includes(".")) {
    throw new ToolInputError("INVALID_PATH", `${field} must not contain "." or ".." segments.`);
  }
  return path.resolve(value);
}

export interface NumberListFile {
  bytes: Uint8Array;
  nonEmptyLines: number;
  /** Unique numbers as the server will store them for the order country (see normalizeForOrder). */
  digitStrings: string[];
  duplicates: number;
  /** Lines with fewer than 9 digits that the server rejects. */
  tooShort: number;
  /** Lines with 9 or more digits that the server rejects for the order country (KR, RU and US have stricter rules). */
  rejectedByCountryRules: number;
}

/** One phone number: digits with spaces, tabs and the usual punctuation. No other whitespace, so no hidden line breaks. */
const PHONE_LINE = /^\+?[\d \t().\-]{1,40}$/;
const MAX_LINE_DIGITS = 17;
/** The line boundaries of Python's str.splitlines(), which the server uses to split the upload. */
const PYTHON_LINE_BREAKS = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;

function errnoOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "EIO";
}

/** Prefix of the idempotency keys this server derives; the rest is a SHA-256 of the request. */
export const DERIVED_KEY_PREFIX = "pmcp1-";

/**
 * Derives the Idempotency-Key of an order from what the order is: service,
 * country and the exact bytes that are uploaded. The same request therefore
 * always carries the same key, even when the caller lost an earlier answer.
 */
export function deriveIdempotencyKey(serviceCode: string, country: string, upload: Uint8Array | string): string {
  const hash = createHash("sha256");
  hash.update(`psyke-mcp-server/v1\n${serviceCode}\n${country}\n`, "utf8");
  if (typeof upload === "string") hash.update(upload, "utf8");
  else hash.update(upload);
  return `${DERIVED_KEY_PREFIX}${hash.digest("hex").slice(0, 56)}`;
}

/**
 * Reads a number list safely: absolute path, regular file only (no symlinks,
 * directories or devices), at most 20 MB, valid UTF-8, and every non-empty
 * line must look like a phone number. The last rule keeps an agent from being
 * talked into uploading some other local file.
 */
export async function readNumberListFile(inputPath: string, country: string): Promise<NumberListFile> {
  const resolved = assertPlainAbsolutePath(inputPath, "input_file_path");
  let handle: fs.FileHandle;
  try {
    const before = await fs.lstat(resolved);
    if (!before.isFile()) {
      throw new ToolInputError("INVALID_FILE", "input_file_path must be a regular file (not a directory, symlink or device).");
    }
    handle = await fs.open(resolved, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error instanceof ToolInputError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "EIO";
    throw new ToolInputError("FILE_NOT_READABLE", `input_file_path could not be opened (${code}).`);
  }
  let bytes: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new ToolInputError("INVALID_FILE", "input_file_path must be a regular file.");
    if (stat.size === 0) throw new ToolInputError("EMPTY_FILE", "input_file_path is empty.");
    if (stat.size > MAX_UPLOAD_BYTES) {
      throw new ToolInputError("FILE_TOO_LARGE", `input_file_path is ${stat.size} bytes; the API accepts at most 20 MB (${MAX_UPLOAD_BYTES} bytes). Split the list.`);
    }
    bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    bytes = bytes.subarray(0, offset);
    // The file must not have grown past the limit while it was being read.
    const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
    if (extra.bytesRead > 0) throw new ToolInputError("FILE_CHANGED", "input_file_path changed while it was being read. Try again.");
  } finally {
    await handle.close();
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ToolInputError("INVALID_FILE", "input_file_path is not UTF-8 text.");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const seen = new Set<string>();
  const digitStrings: string[] = [];
  const badLines: number[] = [];
  let badCount = 0;
  let nonEmpty = 0;
  let duplicates = 0;
  let tooShort = 0;
  let rejectedByCountryRules = 0;
  let lineNumber = 0;
  for (const rawLine of text.split(PYTHON_LINE_BREAKS)) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (line === "") continue;
    nonEmpty += 1;
    const digits = line.replace(/\D/g, "");
    if (!PHONE_LINE.test(line) || digits.length === 0 || digits.length > MAX_LINE_DIGITS) {
      badCount += 1;
      if (badLines.length < 5) badLines.push(lineNumber);
      continue;
    }
    const accepted = normalizeForOrder(digits, country);
    if (accepted === null) {
      if (digits.length < 9) tooShort += 1;
      else rejectedByCountryRules += 1;
    } else if (seen.has(accepted)) {
      duplicates += 1;
    } else {
      seen.add(accepted);
      digitStrings.push(accepted);
    }
  }
  if (badCount > 0) {
    throw new ToolInputError(
      "NOT_A_NUMBER_LIST",
      `input_file_path is not a plain number list: ${badCount} of ${nonEmpty} non-empty lines are not phone numbers ` +
        `(first at line ${badLines.join(", ")}). The file must contain one phone number per line and nothing else. Nothing was uploaded.`,
    );
  }
  return { bytes, nonEmptyLines: nonEmpty, digitStrings, duplicates, tooShort, rejectedByCountryRules };
}

export interface OutputTarget {
  target: string;
  directory: string;
  overwrite: boolean;
}

/**
 * Validates where a result may be written, before anything is downloaded:
 * absolute path, a .csv/.tsv/.txt name, an existing real directory, and an
 * existing target only when `overwrite` is true and it is a regular file.
 */
export async function prepareOutputPath(outputPath: string, overwrite: boolean): Promise<OutputTarget> {
  const target = assertPlainAbsolutePath(outputPath, "output_path");
  if (!OUTPUT_EXTENSIONS.has(path.extname(target).toLowerCase())) {
    throw new ToolInputError("INVALID_PATH", "output_path must end in .csv, .tsv or .txt.");
  }
  const directory = path.dirname(target);
  try {
    const dirStat = await fs.stat(directory);
    if (!dirStat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new ToolInputError("INVALID_PATH", "The directory of output_path does not exist. Create it first.");
  }
  let existing;
  try {
    existing = await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ToolInputError("INVALID_PATH", `output_path could not be checked (${(error as NodeJS.ErrnoException).code ?? "EIO"}).`);
    }
  }
  if (existing) {
    if (!existing.isFile()) {
      throw new ToolInputError("INVALID_PATH", "output_path exists and is not a regular file (directory, symlink or device). Choose another path.");
    }
    if (!overwrite) {
      throw new ToolInputError(
        "FILE_EXISTS",
        "output_path already exists. Nothing was downloaded or written. Choose another path, or pass overwrite: true if the user wants the file replaced.",
      );
    }
  }
  return { target, directory, overwrite };
}

/** Moves the finished temp file into place without ever following or clobbering unexpectedly. */
async function commitOutput(tempPath: string, out: OutputTarget): Promise<void> {
  if (out.overwrite) {
    try {
      const current = await fs.lstat(out.target);
      if (!current.isFile()) throw new ToolInputError("INVALID_PATH", "output_path is no longer a regular file. Nothing was written.");
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
    }
    await fs.rename(tempPath, out.target);
    return;
  }
  try {
    // link() fails with EEXIST instead of replacing, so a file created in the meantime survives.
    await fs.link(tempPath, out.target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new ToolInputError("FILE_EXISTS", "output_path was created by something else during the download. Nothing was overwritten.");
    }
    try {
      await fs.copyFile(tempPath, out.target, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      if ((copyError as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ToolInputError("FILE_EXISTS", "output_path was created by something else during the download. Nothing was overwritten.");
      }
      throw copyError;
    }
  }
  await fs.unlink(tempPath).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// CSV preview helpers
// ---------------------------------------------------------------------------

/**
 * Collects the first records of a streamed CSV/TSV file and counts the rest.
 *
 * A record ends at a newline that is outside double quotes, so a quoted cell
 * that contains a line break (as Python's csv.writer produces) stays one row.
 * If a quote never closes, the collector stops trusting quotes and counts
 * physical lines from there on (`malformedQuotes`).
 */
export class LineCollector {
  readonly lines: string[] = [];
  count = 0;
  malformedQuotes = false;
  private partial = "";
  /** Characters of the current record, including the part not kept in `partial`. */
  private recordChars = 0;
  private inQuotes = false;
  private readonly decoder = new TextDecoder("utf-8");

  constructor(private readonly keep: number) {}

  push(chunk: Uint8Array): void {
    this.consume(this.decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    this.consume(this.decoder.decode());
    if (this.partial !== "") this.emit();
  }

  private consume(text: string): void {
    let start = 0;
    const boundary = /["\n]/g;
    for (;;) {
      const match = boundary.exec(text);
      if (match === null) {
        this.append(text.slice(start));
        return;
      }
      const at = match.index;
      if (text.charCodeAt(at) === 0x22) {
        // Quote state is tracked on the whole stream, not on the clipped copy kept for the preview.
        if (!this.malformedQuotes) this.inQuotes = !this.inQuotes;
        continue;
      }
      if (this.inQuotes) {
        if (this.recordChars + (at - start) <= MAX_QUOTED_RECORD_CHARS) continue;
        this.inQuotes = false;
        this.malformedQuotes = true;
      }
      this.append(text.slice(start, at));
      this.emit();
      start = at + 1;
    }
  }

  private append(piece: string): void {
    this.recordChars += piece.length;
    const room = MAX_PREVIEW_LINE_CHARS - this.partial.length;
    if (room > 0) this.partial += piece.slice(0, room);
  }

  private emit(): void {
    let line = this.partial;
    this.partial = "";
    this.recordChars = 0;
    if (this.count === 0 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "") return;
    this.count += 1;
    if (this.lines.length < this.keep) this.lines.push(line);
  }
}

/** Picks the cell delimiter from the header line, the way the API does; Content-Type only breaks a tie. */
export function sniffDelimiter(headerLine: string, contentType: string): string {
  if (headerLine.includes(",")) return ",";
  if (headerLine.includes("\t")) return "\t";
  return contentType.includes("tab-separated") ? "\t" : ",";
}

/** Splits one CSV (or TSV) line into cells, honouring double quotes. */
export function parseDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell === "") {
      quoted = true;
    } else if (ch === delimiter) {
      cells.push(cell);
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  return cells.slice(0, MAX_PREVIEW_COLUMNS).map((c) => (c.length > MAX_PREVIEW_CELL_CHARS ? `${c.slice(0, MAX_PREVIEW_CELL_CHARS)}...` : c));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export function createServer(deps: ServerDeps = {}): McpServer {
  const env = deps.env ?? process.env;
  const envKey = (env.PSYKE_API_KEY ?? "").trim();
  const baseUrl = env.PSYKE_API_BASE_URL;
  const version = deps.version ?? "0.0.0";

  /** Every key this process has seen (environment, credentials file, a created account). All are redacted. */
  const knownKeys = new Set<string>();
  if (envKey) knownKeys.add(envKey);
  const redact = (text: string): string => {
    let out = text;
    for (const key of knownKeys) out = redactSecrets(out, key);
    return redactSecrets(out);
  };
  /** An account whose key could not be written to the credentials file. It lives in memory until it is saved. */
  let unsaved: { credentials: StoredCredentials; fallbackFile: string | null } | undefined;
  /** Origin of the key used by the most recent call, for the 401 hint. */
  let origin: KeyOrigin | undefined;

  const credentialsFile = (): string => resolveCredentialsPath(env, deps.homeDir);

  type KeyState = { kind: "key"; key: string } | { kind: "none" } | { kind: "problem"; error: unknown };

  /**
   * Finds the key for one call. PSYKE_API_KEY wins and the credentials file is then not even opened.
   * Otherwise the file is read on every call, so an account created a moment ago works at once.
   * A stored key is only returned for the base URL it was issued by.
   */
  const resolveKey = async (): Promise<KeyState> => {
    if (envKey) {
      origin = { source: "env" };
      return { kind: "key", key: envKey };
    }
    try {
      const file = credentialsFile();
      const stored = await readCredentials(file);
      const credentials = stored ?? unsaved?.credentials;
      if (!credentials) return { kind: "none" };
      knownKeys.add(credentials.api_key);
      const current = resolveBaseUrl(baseUrl);
      let issuedBy: string | null;
      try {
        issuedBy = resolveBaseUrl(credentials.base_url);
      } catch {
        issuedBy = null;
      }
      if (issuedBy !== current) {
        throw new ToolInputError(
          "CREDENTIALS_BASE_URL_MISMATCH",
          `The saved API key${stored ? ` in ${file}` : ""} was issued by ${credentials.base_url} and is never sent to another address. ` +
            `This server is configured for ${current}, so no request was made. Remove PSYKE_API_BASE_URL (or set it back) to use the saved account, ` +
            "or set PSYKE_API_KEY to a key of the configured API.",
        );
      }
      origin = stored ? { source: "file", file } : { source: "session" };
      return { kind: "key", key: credentials.api_key };
    } catch (error) {
      return { kind: "problem", error };
    }
  };

  /** Like `ok`, but prints each row of `rows` on one line instead of one line per cell. */
  const okWithCompactRows = (payload: Record<string, unknown>, rowsKey: string, rows: unknown[][]): CallToolResult => {
    const token = `rows-${randomUUID()}`;
    const pretty = JSON.stringify({ ...payload, [rowsKey]: token }, null, 2);
    const body = rows.length === 0 ? "[]" : `[\n${rows.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`;
    return { content: [{ type: "text", text: redact(pretty.replace(`"${token}"`, () => body)) }] };
  };
  /**
   * Renders a payload. `reveal` maps placeholder tokens to short texts that are put in after redaction:
   * it exists for key_prefix, which looks like a key to the redactor but is meant to be shown.
   */
  const render = (payload: unknown, reveal?: Record<string, string>): string => {
    let text = redact(JSON.stringify(payload, null, 2));
    for (const [token, shown] of Object.entries(reveal ?? {})) text = text.split(token).join(shown);
    // A revealed text can never complete a key, but a full key in the output is the one thing that must not happen.
    for (const key of knownKeys) if (text.includes(key)) text = redact(text);
    return text;
  };
  const ok = (payload: unknown, reveal?: Record<string, string>): CallToolResult => ({
    content: [{ type: "text", text: render(payload, reveal) }],
  });
  const fail = (payload: unknown, reveal?: Record<string, string>): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: render(payload, reveal) }],
  });
  const noKey = (): CallToolResult =>
    fail({
      error: {
        code: "API_KEY_REQUIRED",
        message: NO_KEY_MESSAGE,
        instant_start: "psyke_create_account",
        product: LINKS.product,
        docs: LINKS.docs,
        keyless_tools: ["psyke_format_e164", "psyke_estimate_cost", "psyke_create_account"],
      },
    });

  const describeError = (error: unknown, override?: HintOverride): Record<string, unknown> => {
    if (error instanceof PsykeApiError) return errorPayload(error, origin, override);
    if (error instanceof ToolInputError || error instanceof CredentialsError) {
      return { code: error.code, http_status: null, message: error.message, retry_after_seconds: null };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { code: "INTERNAL_ERROR", http_status: null, message: message.slice(0, 500), retry_after_seconds: null };
  };
  const failure = (error: unknown, extra: Record<string, unknown> = {}, override?: HintOverride): CallToolResult =>
    fail({ error: describeError(error, override), ...extra });

  /** The answer of a tool that needs a key when there is none, or when the saved one must not be used. */
  const keyFailure = (state: { kind: "none" } | { kind: "problem"; error: unknown }): CallToolResult =>
    state.kind === "none" ? noKey() : failure(state.error, { request_sent: false });

  /** Builds the API client, or throws a PsykeApiError describing the configuration problem. Without a key it is anonymous. */
  const makeClient = (apiKey?: string): PsykeClient =>
    new PsykeClient({
      apiKey,
      baseUrl,
      fetch: deps.fetch,
      userAgent: `${SERVER_NAME}/${version}`,
      ...deps.timeouts,
    });

  const server = new McpServer(
    { name: SERVER_NAME, version },
    {
      instructions:
        "PSYKE Number Intelligence tools. psyke_format_e164 and psyke_estimate_cost work offline without an API key. " +
        "The other tools need an API key: PSYKE_API_KEY, or the key of an account made with psyke_create_account, which is saved in a local credentials file and never shown. " +
        "To start with no account: psyke_create_account, then psyke_create_topup (the user pays the invoice themselves; creating it moves no money), " +
        "then psyke_get_topup until credited is true. Both create tools explain what they will do first and only act with confirm_create: true, after the user agreed. " +
        "psyke_submit_verification spends prepaid wallet balance: call it without " +
        "confirm_charge first to get a dry-run estimate, show the estimate to the user, and only send confirm_charge: true " +
        "after the user has approved the charge, passing the idempotency_key and max_cost_usd from the dry run. If a confirmed call times out, repeat it unchanged: the same request always carries the same key and is not charged twice.",
    },
  );

  // -- psyke_format_e164 ----------------------------------------------------
  server.registerTool(
    "psyke_format_e164",
    {
      title: "Format phone numbers to E.164",
      description:
        "Clean a phone-number list offline: trim, normalize to E.164, remove duplicates and report the entries that are not valid numbers. " +
        "Runs locally with no API key and no network access. Returns { valid_e164, duplicates_removed, invalid, stats }. " +
        "Numbers without a leading + are read as national numbers of default_country when it is given, otherwise as full international digits.",
      inputSchema: {
        numbers: z.array(z.string().max(256)).min(1).max(MAX_NUMBERS_PER_CALL).describe("Phone numbers in any common format."),
        default_country: z
          .string()
          .regex(/^[A-Za-z]{2}$/)
          .optional()
          .describe("ISO 3166-1 alpha-2 region used for numbers written without a country calling code, for example US."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (args.default_country !== undefined && !toSupportedCountry(args.default_country)) {
        return failure(new ToolInputError("UNKNOWN_REGION", `default_country "${args.default_country.toUpperCase()}" is not a known ISO 3166-1 alpha-2 region.`));
      }
      const result = formatE164(args.numbers, args.default_country);
      const invalidShown = result.invalid.slice(0, MAX_INVALID_EXAMPLES);
      return ok({
        valid_e164: result.valid_e164,
        duplicates_removed: result.duplicates_removed,
        invalid: invalidShown,
        ...(result.invalid.length > invalidShown.length
          ? { invalid_truncated: `Showing ${invalidShown.length} of ${result.invalid.length} invalid entries.` }
          : {}),
        stats: result.stats,
      });
    },
  );

  // -- psyke_estimate_cost --------------------------------------------------
  server.registerTool(
    "psyke_estimate_cost",
    {
      title: "Estimate verification cost",
      description:
        "Estimate the total USD cost of a bulk verification for a service_code and either a count or a list of numbers " +
        "(the list is cleaned and de-duplicated first, as in psyke_format_e164). Uses the live price when an API key is configured; " +
        `without a key it returns an indicative estimate from an offline price snapshot and says so. Never places an order. Minimum order: ${MIN_ORDER_NUMBERS} valid numbers.`,
      inputSchema: {
        service_code: z.string().min(1).max(64).describe("Service code, for example tg-active or ws-registered."),
        count: z.number().int().min(1).max(100_000_000).optional().describe("How many numbers will be checked. Give either count or numbers."),
        numbers: z.array(z.string().max(256)).min(1).max(MAX_NUMBERS_PER_CALL).optional().describe("The numbers themselves. Give either count or numbers."),
        default_country: z
          .string()
          .regex(/^[A-Za-z]{2}$/)
          .optional()
          .describe("ISO 3166-1 alpha-2 region for numbers written without a country calling code (only used with numbers)."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        if ((args.count === undefined) === (args.numbers === undefined)) {
          throw new ToolInputError("VALIDATION_ERROR", "Give exactly one of count or numbers.");
        }
        const serviceCode = args.service_code.trim();
        let count: number;
        let cleaning: Record<string, unknown> | undefined;
        if (args.numbers !== undefined) {
          if (args.default_country !== undefined && !toSupportedCountry(args.default_country)) {
            throw new ToolInputError("UNKNOWN_REGION", `default_country "${args.default_country.toUpperCase()}" is not a known ISO 3166-1 alpha-2 region.`);
          }
          const formatted = formatE164(args.numbers, args.default_country);
          count = formatted.stats.valid_unique;
          cleaning = formatted.stats as unknown as Record<string, unknown>;
        } else {
          count = args.count as number;
        }

        let service: ServiceInfo | undefined;
        let priceSource: "live" | "indicative" = "indicative";
        let liveProblem: Record<string, unknown> | undefined;
        const auth = await resolveKey();
        if (auth.kind === "problem") {
          // A saved key that cannot be used does not stop an offline estimate.
          liveProblem = describeError(auth.error);
        } else if (auth.kind === "key") {
          try {
            const services = await makeClient(auth.key).listServices();
            service = services.find((s) => s.code === serviceCode);
            priceSource = "live";
            if (!service) {
              throw new ToolInputError(
                "UNKNOWN_SERVICE",
                `Unknown service_code "${serviceCode}". Live codes: ${services.map((s) => s.code).join(", ")}.`,
              );
            }
          } catch (error) {
            if (!(error instanceof PsykeApiError)) throw error;
            liveProblem = describeError(error);
            priceSource = "indicative";
          }
        }
        if (!service) {
          service = findFallbackService(serviceCode);
          if (!service) {
            throw new ToolInputError(
              "UNKNOWN_SERVICE",
              `"${serviceCode}" is not in the offline price snapshot (${FALLBACK_SERVICES.map((s) => s.code).join(", ")}). ` +
                "The snapshot is a subset: the live catalog can offer codes that are not in it. Set PSYKE_API_KEY and use psyke_list_services for the live catalog and prices.",
            );
          }
        }

        const total = count * service.price_per_number;
        const notices: string[] = [];
        if (priceSource === "indicative") notices.push(INDICATIVE_NOTICE);
        if (liveProblem) notices.push("The live price could not be read (see live_price_error), so the offline snapshot was used.");
        if (count < MIN_ORDER_NUMBERS) {
          notices.push(`Below the minimum order: the API accepts orders of at least ${MIN_ORDER_NUMBERS} valid, unique numbers.`);
        }
        notices.push("The server counts valid, unique numbers itself; the charged amount is its input_count multiplied by the live price.");
        return ok({
          service_code: service.code,
          service_name: service.name,
          platform: service.platform,
          count,
          price_per_number_usd: service.price_per_number,
          estimated_cost_usd: formatUsd(total),
          currency: "USD",
          price_source: priceSource,
          ...(priceSource === "indicative" ? { price_as_of: FALLBACK_AS_OF } : {}),
          meets_minimum_order: count >= MIN_ORDER_NUMBERS,
          ...(cleaning ? { cleaning } : {}),
          ...(liveProblem ? { live_price_error: liveProblem } : {}),
          notices,
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -- psyke_list_services --------------------------------------------------
  server.registerTool(
    "psyke_list_services",
    {
      title: "List services and live prices",
      description:
        "List the live service catalog: service codes (for example tg-active, ws-registered), the platform each one checks and the current price_per_number in USD. Requires an API key.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const services = await makeClient(auth.key).listServices();
        return ok({ services, currency: "USD", minimum_order_numbers: MIN_ORDER_NUMBERS });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -- psyke_list_countries -------------------------------------------------
  server.registerTool(
    "psyke_list_countries",
    {
      title: "List supported countries",
      description:
        "List the countries accepted in the country field of an order: two-letter code, English name and calling code (area_code, digits only). " +
        "Optional query filters by code, name or calling code. Requires an API key.",
      inputSchema: {
        query: z.string().max(64).optional().describe("Case-insensitive filter on code or name, or a calling code such as 82 or +82."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const all = await makeClient(auth.key).listCountries();
        const query = (args.query ?? "").trim().toLowerCase();
        let countries = all;
        if (query !== "") {
          const digits = /^\+?\d+$/.test(query) ? query.replace(/\D/g, "") : null;
          countries = all.filter((c) =>
            digits !== null ? c.area_code === digits : c.code.toLowerCase() === query || c.name.toLowerCase().includes(query),
          );
        }
        return ok({ total: all.length, matched: countries.length, countries });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -- psyke_get_balance ----------------------------------------------------
  server.registerTool(
    "psyke_get_balance",
    {
      title: "Get wallet balance",
      description: "Return the prepaid wallet balance (token_balance, a decimal string) and currency (USD) of the workspace that owns the API key. Requires an API key.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        return ok(await makeClient(auth.key).getBalance());
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -- psyke_submit_verification -------------------------------------------
  server.registerTool(
    "psyke_submit_verification",
    {
      title: "Submit a bulk verification order (spends wallet balance)",
      description:
        "Submit a bulk verification order from numbers or from input_file_path (a local UTF-8 text file, one number per line, at most 20 MB) " +
        "for a service_code and a country. THIS SPENDS PREPAID WALLET BALANCE: the order is charged the moment it is accepted. " +
        "Without confirm_charge: true the tool sends nothing that can charge and returns a dry-run estimate plus an idempotency_key. " +
        "Show that estimate to the user, and call again with the same arguments, confirm_charge: true and that idempotency_key only after the user approves the charge. " +
        "The idempotency_key is derived from the service, the country and the exact number list, so the same request always carries the same key: " +
        "repeating a call (for example after a timeout) returns the original order (replayed: true) and is not charged twice, " +
        "and a key from a dry run is refused if the list, service or country changed afterwards. " +
        "To deliberately order the same list again, pass your own new idempotency_key. " +
        `Minimum ${MIN_ORDER_NUMBERS} valid, unique numbers. Requires an API key.`,
      inputSchema: {
        service_code: z.string().min(1).max(64).describe("Service code from psyke_list_services, for example tg-active."),
        country: z.string().min(2).max(2).describe("Two-letter country code from psyke_list_countries, for example US."),
        numbers: z
          .array(z.string().max(256))
          .min(1)
          .max(MAX_NUMBERS_PER_CALL)
          .optional()
          .describe("Phone numbers to check. They are cleaned to E.164 and de-duplicated locally first. Give either numbers or input_file_path."),
        input_file_path: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe("Absolute path of a local text file with one phone number per line (at most 20 MB). Give either numbers or input_file_path."),
        idempotency_key: z
          .string()
          .min(1)
          .max(MAX_IDEMPOTENCY_KEY_LENGTH)
          .optional()
          .describe(
            "Up to 64 characters. When omitted, the key is derived from service_code, country and the number list, so an identical call always uses the same key. " +
              "Pass the key from the dry run when confirming or retrying. Pass your own new value only to order an identical list again as a separate, separately charged order.",
          ),
        confirm_charge: z
          .boolean()
          .optional()
          .describe("Must be exactly true to place and pay for the order. Omitted or false returns a dry-run estimate and charges nothing."),
        max_cost_usd: z
          .number()
          .positive()
          .max(1_000_000_000)
          .optional()
          .describe(
            "Optional spending ceiling in USD for a confirmed call: the estimated_cost_usd the user approved in the dry run. " +
              "The order is not sent when the current estimate is higher (the price or the list changed).",
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      // Strict identity check on the raw argument: nothing but the boolean true confirms a charge.
      const confirmed = (args as { confirm_charge?: unknown }).confirm_charge === true;
      let idempotencyKey: string | undefined;
      let postStarted = false;
      try {
        // 1. Local validation. No request has been made yet.
        const serviceCode = args.service_code.trim();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(serviceCode)) {
          throw new ToolInputError("UNKNOWN_SERVICE", "service_code must be a code from psyke_list_services.");
        }
        const country = args.country.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(country)) {
          throw new ToolInputError("UNKNOWN_COUNTRY", "country must be a two-letter code from psyke_list_countries.");
        }
        if ((args.numbers === undefined) === (args.input_file_path === undefined)) {
          throw new ToolInputError("VALIDATION_ERROR", "Give exactly one of numbers or input_file_path.");
        }
        if (args.idempotency_key !== undefined) {
          if (!isValidIdempotencyKey(args.idempotency_key)) {
            throw new ToolInputError(
              "VALIDATION_ERROR",
              `idempotency_key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters with no leading or trailing space.`,
            );
          }
          // Echoed in every later error of this call, so a caller never loses the key of an earlier attempt.
          idempotencyKey = args.idempotency_key;
        }

        let upload: Uint8Array | string;
        let digitStrings: string[];
        let localCounts: Record<string, unknown>;
        const warnings: string[] = [];
        const countryRule = ORDER_COUNTRY_RULES[country];
        if (args.numbers !== undefined) {
          const region = toSupportedCountry(country);
          const formatted = formatE164(args.numbers, region);
          // Apply the same per-country rule as the server, so the count, the estimate and the upload agree with it.
          const seen = new Set<string>();
          digitStrings = [];
          let rejected = 0;
          let merged = 0;
          for (const e164 of formatted.valid_e164) {
            const accepted = normalizeForOrder(e164.slice(1), country);
            if (accepted === null) rejected += 1;
            else if (seen.has(accepted)) merged += 1;
            else {
              seen.add(accepted);
              digitStrings.push(accepted);
            }
          }
          upload = `${digitStrings.join("\n")}\n`;
          localCounts = {
            source: "numbers",
            submitted: formatted.stats.input_count,
            valid_unique: digitStrings.length,
            duplicates_removed: formatted.stats.duplicates_removed + merged,
            invalid: formatted.stats.invalid_count,
            rejected_by_country_rules: rejected,
          };
          if (rejected > 0) {
            warnings.push(
              `${rejected} valid numbers do not match the rule the API applies to ${country} orders (${countryRule ?? "at least 9 digits"}). ` +
                "The API would reject them, so they were left out of the upload, the count and the estimate.",
            );
          }
          if (!region) {
            warnings.push(`Country ${country} has no local formatting rules here, so only numbers written with their country calling code were accepted.`);
          }
          if (Buffer.byteLength(upload, "utf8") > MAX_UPLOAD_BYTES) {
            throw new ToolInputError("FILE_TOO_LARGE", "The number list is larger than 20 MB. Split it into several orders.");
          }
        } else {
          const file = await readNumberListFile(args.input_file_path as string, country);
          digitStrings = file.digitStrings;
          upload = file.bytes;
          localCounts = {
            source: "input_file_path",
            non_empty_lines: file.nonEmptyLines,
            valid_unique: file.digitStrings.length,
            duplicates_removed: file.duplicates,
            shorter_than_9_digits: file.tooShort,
            rejected_by_country_rules: file.rejectedByCountryRules,
          };
          if (file.rejectedByCountryRules > 0) {
            warnings.push(
              `${file.rejectedByCountryRules} lines do not match the rule the API applies to ${country} orders (${countryRule ?? "at least 9 digits"}). ` +
                "The API will reject them; they are not in the count or the estimate.",
            );
          }
          warnings.push(
            "The file is uploaded as it is and normalized by the server for the chosen country. Numbers written without their country calling code may be accepted and billed as they stand; psyke_format_e164 can clean the list first.",
          );
        }
        const localCount = digitStrings.length;
        if (localCount < MIN_ORDER_NUMBERS) {
          throw new ToolInputError(
            "MIN_NUMBERS",
            `Minimum ${MIN_ORDER_NUMBERS} valid numbers required (got ${localCount} after local cleaning and the API's rules for ${country}).`,
          );
        }

        // 2. The key. Derived from the request, so an identical call always carries the same key and a
        //    blind retry replays the original order instead of creating a second one.
        const derivedKey = deriveIdempotencyKey(serviceCode, country, upload);
        if (idempotencyKey !== undefined && idempotencyKey.startsWith(DERIVED_KEY_PREFIX) && idempotencyKey !== derivedKey) {
          if (confirmed) {
            throw new ToolInputError(
              "IDEMPOTENCY_KEY_MISMATCH",
              "This idempotency_key was issued for a different request: the number list, service_code or country is not the one it was derived from. " +
                "Call again without confirm_charge to get a new dry run for the current arguments, and show the user the new estimate.",
            );
          }
          warnings.push("The idempotency_key passed in belongs to a different number list, service_code or country. A new key was issued for this request.");
          idempotencyKey = derivedKey;
        }
        idempotencyKey ??= derivedKey;
        const client = makeClient(auth.key);

        // 3. The guard: without confirm_charge === true nothing is posted.
        if (!confirmed) {
          // Read-only catalog checks, so the user sees a validated service, country and live price.
          const [services, countries] = await Promise.all([client.listServices(), client.listCountries()]);
          const service = services.find((s) => s.code === serviceCode);
          if (!service) {
            throw new ToolInputError("UNKNOWN_SERVICE", `Unknown service_code "${serviceCode}". Live codes: ${services.map((s) => s.code).join(", ")}.`);
          }
          const countryInfo: CountryInfo | undefined = countries.find((c) => c.code.toUpperCase() === country);
          if (!countryInfo) {
            throw new ToolInputError("UNKNOWN_COUNTRY", `Unknown country "${country}". Use psyke_list_countries to find the code.`);
          }
          if (countryInfo.area_code) {
            const mismatched = digitStrings.reduce((n, d) => (d.startsWith(countryInfo.area_code) ? n : n + 1), 0);
            if (mismatched > 0) {
              warnings.push(
                `${mismatched} of ${localCount} numbers do not start with calling code ${countryInfo.area_code} of ${country}. ` +
                  "They may be in national format or belong to another country; the server decides which ones it accepts and bills.",
              );
            }
          }
          const estimatedCost = formatUsd(localCount * service.price_per_number);
          let wallet: Record<string, unknown>;
          try {
            const balance = await client.getBalance();
            const available = Number.parseFloat(balance.token_balance);
            wallet = {
              token_balance: balance.token_balance,
              currency: balance.currency,
              covers_estimate: Number.isFinite(available) ? available >= localCount * service.price_per_number : null,
            };
          } catch (error) {
            wallet = { error: error instanceof PsykeApiError ? describeError(error) : { code: "INTERNAL_ERROR" } };
          }
          return ok({
            dry_run: true,
            charged: false,
            order_created: false,
            service: { code: service.code, name: service.name, platform: service.platform },
            country: countryInfo,
            local_counts: localCounts,
            estimate: {
              count: localCount,
              price_per_number_usd: service.price_per_number,
              estimated_cost_usd: estimatedCost,
              currency: "USD",
              note: "Local estimate. The server counts valid, unique numbers itself and charges its own input_count multiplied by the live price.",
            },
            wallet,
            idempotency_key: idempotencyKey,
            warnings,
            next_step:
              "Nothing was submitted. Show this estimate to the user. Only after the user approves the charge, call psyke_submit_verification again " +
              `with the same service_code, country and numbers or input_file_path, plus confirm_charge: true, idempotency_key: "${idempotencyKey}" ` +
              `and max_cost_usd: ${Number(estimatedCost)}. The key only works for exactly this request. ` +
              "If an order with this key already exists (the same list was ordered before), the API returns that order instead of a new one; " +
              "to order the same list again, pass a new idempotency_key of your own.",
          });
        }

        // 4. Confirmed. The API checks the key for a replay before anything else and validates service and
        //    country itself, so no catalog request stands between a retry and the POST. The one exception
        //    is the price check the caller asked for with max_cost_usd.
        if (args.max_cost_usd !== undefined) {
          const services = await client.listServices();
          const service = services.find((s) => s.code === serviceCode);
          if (!service) {
            throw new ToolInputError("UNKNOWN_SERVICE", `Unknown service_code "${serviceCode}". Live codes: ${services.map((s) => s.code).join(", ")}.`);
          }
          const current = localCount * service.price_per_number;
          // Compared at the 6-decimal resolution the API bills in, so the value a dry run suggests always passes its own check.
          if (Math.round(current * 1e6) > Math.round(args.max_cost_usd * 1e6)) {
            throw new ToolInputError(
              "COST_ABOVE_MAX",
              `The current estimate is ${formatUsd(current)} USD (${localCount} numbers at ${service.price_per_number} USD), which is above max_cost_usd ${args.max_cost_usd}. ` +
                "Call again without confirm_charge and show the user the new estimate.",
            );
          }
        }

        // The one request that charges the wallet.
        postStarted = true;
        const order = await client.createOrder({ serviceCode, country, file: upload, idempotencyKey });
        const replayed = order.replayed === true;
        const failedReplay = replayed && order.status === "failed";
        if (replayed) {
          warnings.unshift(
            "REPLAYED: an order with this idempotency_key already existed, so the original order was returned and nothing new was charged. " +
              "The arguments of this call were not used. This is the earlier order, with its earlier result: to check the same list again as a new, separately charged order, " +
              "ask the user and call with a new idempotency_key of your own.",
          );
          if (failedReplay) {
            warnings.push(
              "The original order FAILED and was refunded. No new order was created, and none will be created with this idempotency_key. " +
                "To submit the list again, call with a new idempotency_key of your own (after the user approves a new charge).",
            );
          }
          if (order.service_code !== serviceCode || order.country.toUpperCase() !== country) {
            warnings.push(
              `The original order differs from this request (original: ${order.service_code}, ${order.country}, ${order.input_count} numbers). ` +
                "To place a different order, use a new idempotency_key.",
            );
          }
        }
        if (order.input_count !== localCount) {
          warnings.push(
            replayed
              ? `The original order has ${order.input_count} numbers; this request has ${localCount} after local cleaning. They may be different lists.`
              : `The server accepted and billed ${order.input_count} numbers; the local count was ${localCount}. The charged amount is order.cost.`,
          );
        }
        if (!replayed && args.max_cost_usd !== undefined && Math.round(Number.parseFloat(order.cost) * 1e6) > Math.round(args.max_cost_usd * 1e6)) {
          warnings.push(`The charged cost ${order.cost} USD is above max_cost_usd ${args.max_cost_usd}: the server counted more numbers than the local estimate. Tell the user.`);
        }
        return ok({
          dry_run: false,
          charged: !replayed,
          replayed,
          order,
          idempotency_key: idempotencyKey,
          local_counts: localCounts,
          warnings,
          next_step: failedReplay
            ? "Nothing is running. Tell the user the earlier order failed and was refunded (psyke_get_order shows the failure message), and ask before submitting again with a new idempotency_key."
            : `Poll psyke_get_order with order_id "${order.order_id}" every 30 to 60 seconds. When status is completed, call psyke_get_result once. A failed order is refunded.`,
        });
      } catch (error) {
        if (!postStarted) {
          if (!confirmed) return failure(error, { charged: false, order_created: false });
          // A confirmed call that stopped before its POST. This call charged nothing, but the key is stable,
          // so an earlier call with the same key (one that timed out, for example) may have created the order.
          // Do not state "charged: false" about the order as a whole.
          return failure(error, {
            charged_by_this_call: false,
            order_created_by_this_call: false,
            earlier_attempt_with_this_key: "not_checked",
            ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}),
            next_step:
              "This call stopped before sending an order, so it charged nothing itself. It did not check whether an earlier call with the same " +
              "idempotency_key (for example one that timed out) created an order. If there was such a call, do not report the order as not charged and do not switch to a new key: " +
              "fix the problem reported in error and call again with the original arguments, confirm_charge: true and the same idempotency_key. " +
              "The API then returns the original order (replayed: true) or places it once.",
          });
        }
        // The POST was sent. Whether it charged depends on how it failed.
        // Only an error object produced by the API itself proves that nothing was charged. A 4xx or 5xx
        // without an API code (a proxy page, for example) says nothing about what the origin did.
        const definite =
          error instanceof PsykeApiError &&
          error.kind === "http" &&
          !error.code.startsWith("HTTP_") &&
          ((error.status >= 400 && error.status < 500) || error.code === "ORDER_REF_CONFLICT");
        if (definite) return failure(error, { charged: false, order_created: false, idempotency_key: idempotencyKey });
        return failure(error, {
          charged: "unknown",
          order_created: "unknown",
          idempotency_key: idempotencyKey,
          next_step:
            "The request may or may not have reached the server, so the order may exist and may have been charged. " +
            `To find out safely, call psyke_submit_verification again with exactly the same arguments, confirm_charge: true and idempotency_key: "${idempotencyKey}". ` +
            "With the same key the API returns the original order (replayed: true) instead of charging again. Do not retry with a new key.",
        });
      }
    },
  );
  // -- psyke_get_order ------------------------------------------------------
  server.registerTool(
    "psyke_get_order",
    {
      title: "Get order status",
      description:
        "Poll one order: status (draft, queued, running, completed or failed; completed and failed are final), input and result counts, timestamps and the failure message. " +
        "Poll every 30 to 60 seconds until status is completed or failed. A failed order is refunded. Requires an API key.",
      inputSchema: {
        order_id: z.string().min(1).max(64).describe("The order_id returned by psyke_submit_verification."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const orderId = args.order_id.trim();
        if (!isValidOrderId(orderId)) throw new ToolInputError("VALIDATION_ERROR", "order_id must be the id returned by psyke_submit_verification.");
        const order = await makeClient(auth.key).getOrder(orderId);
        const final = order.status === "completed" || order.status === "failed";
        return ok({
          ...order,
          is_final: final,
          next_step:
            order.status === "completed"
              ? "Call psyke_get_result once to read the result."
              : order.status === "failed"
                ? "The order failed and the charge was refunded. See failure_message."
                : "Not finished. Poll again in 30 to 60 seconds.",
        });
      } catch (error) {
        return failure(error);
      }
    },
  );

  // -- psyke_get_result -----------------------------------------------------
  server.registerTool(
    "psyke_get_result",
    {
      title: "Get order result (preview, optional save to file)",
      description:
        `Fetch the result of a completed order. Returns the total row count, the byte size, the column names and a preview of the first rows only (preview_rows, default ${DEFAULT_PREVIEW_ROWS}, maximum ${MAX_PREVIEW_ROWS}, and at most about ${MAX_PREVIEW_TOTAL_CHARS} characters); ` +
        "the full file is never placed in the conversation. To keep the full file, pass output_path (an absolute path ending in .csv, .tsv or .txt in an existing directory). " +
        "An existing file is never replaced unless overwrite is true. Before completion the API answers NOT_READY: poll psyke_get_order instead. Requires an API key.",
      inputSchema: {
        order_id: z.string().min(1).max(64).describe("The order_id returned by psyke_submit_verification."),
        preview_rows: z
          .number()
          .int()
          .min(0)
          .max(MAX_PREVIEW_ROWS)
          .optional()
          .describe(`How many data rows to return in the preview (default ${DEFAULT_PREVIEW_ROWS}, maximum ${MAX_PREVIEW_ROWS}).`),
        output_path: z.string().min(1).max(4096).optional().describe("Absolute path to save the full result to (.csv, .tsv or .txt). Omit to save nothing."),
        overwrite: z.boolean().optional().describe("Replace output_path if it already exists. Default false: an existing file makes the call fail."),
      },
      // Not read-only: with output_path it writes a local file, and with overwrite it replaces one.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      let tempPath: string | undefined;
      let tempHandle: fs.FileHandle | undefined;
      try {
        const orderId = args.order_id.trim();
        if (!isValidOrderId(orderId)) throw new ToolInputError("VALIDATION_ERROR", "order_id must be the id returned by psyke_submit_verification.");
        const requested = args.preview_rows ?? DEFAULT_PREVIEW_ROWS;
        const previewRows = Math.max(0, Math.min(MAX_PREVIEW_ROWS, Math.trunc(requested)));
        const out = args.output_path !== undefined ? await prepareOutputPath(args.output_path, args.overwrite === true) : undefined;
        const client = makeClient(auth.key);

        if (out) {
          const candidate = path.join(out.directory, `.${path.basename(out.target)}.${randomUUID()}.part`);
          try {
            tempHandle = await fs.open(candidate, "wx", 0o600);
          } catch (error) {
            throw new ToolInputError("OUTPUT_NOT_WRITABLE", `The directory of output_path is not writable (${errnoOf(error)}). Nothing was downloaded.`);
          }
          tempPath = candidate;
        }
        const collector = new LineCollector(previewRows + 1);
        const handle = tempHandle;
        const download = await client.downloadResult(orderId, async (chunk) => {
          collector.push(chunk);
          if (handle) {
            let written = 0;
            while (written < chunk.byteLength) {
              const { bytesWritten } = await handle.write(chunk, written, chunk.byteLength - written);
              written += bytesWritten;
            }
          }
        });
        collector.end();

        let savedTo: string | null = null;
        if (out && tempHandle && tempPath) {
          try {
            await tempHandle.close();
            tempHandle = undefined;
            await commitOutput(tempPath, out);
          } catch (error) {
            if (error instanceof ToolInputError) throw error;
            throw new ToolInputError("OUTPUT_WRITE_FAILED", `The result was downloaded but could not be saved to output_path (${errnoOf(error)}).`);
          }
          tempPath = undefined;
          savedTo = out.target;
        }

        const header = collector.lines[0];
        const delimiter = sniffDelimiter(header ?? "", download.contentType);
        const columns = header !== undefined ? parseDelimitedLine(header, delimiter) : [];
        const totalRows = Math.max(0, collector.count - 1);
        // The preview is capped by rows and by total size, so a wide file cannot flood the conversation.
        const preview: string[][] = [];
        let previewChars = 0;
        let budgetReached = false;
        for (const record of collector.lines.slice(1, previewRows + 1)) {
          const row = parseDelimitedLine(record, delimiter);
          const size = JSON.stringify(row).length;
          if (preview.length > 0 && previewChars + size > MAX_PREVIEW_TOTAL_CHARS) {
            budgetReached = true;
            break;
          }
          preview.push(row);
          previewChars += size;
        }
        const notices: string[] = [];
        if (totalRows > preview.length) {
          notices.push(
            savedTo
              ? `Preview only: ${preview.length} of ${totalRows} rows are shown. The full file was saved to saved_to.`
              : `Preview only: ${preview.length} of ${totalRows} rows are shown. Pass output_path to save the full file to disk.`,
          );
        } else {
          notices.push("All rows are shown.");
        }
        if (budgetReached) notices.push(`The preview was cut at about ${MAX_PREVIEW_TOTAL_CHARS} characters because the rows are wide.`);
        if (collector.malformedQuotes) notices.push("The file has an unbalanced double quote, so from that point rows were counted by physical line.");
        return okWithCompactRows(
          {
            order_id: orderId,
            content_type: download.contentType,
            suggested_file_name: download.fileName,
            total_bytes: download.totalBytes,
            total_rows: totalRows,
            columns,
            preview_rows_returned: preview.length,
            preview_truncated: totalRows > preview.length,
            preview: [],
            saved_to: savedTo,
            notice: notices.join(" "),
          },
          "preview",
          preview,
        );
      } catch (error) {
        return failure(error);
      } finally {
        if (tempHandle) await tempHandle.close().catch(() => undefined);
        if (tempPath) await fs.unlink(tempPath).catch(() => undefined);
      }
    },
  );

  // -- psyke_create_account -------------------------------------------------
  // Calls of this tool run one after another. A client may send two at once, and the second must
  // see the credentials file the first one wrote instead of creating a second account.
  let accountCalls: Promise<unknown> = Promise.resolve();
  const serializeAccountCalls = (run: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    const result = accountCalls.then(run, run);
    accountCalls = result.catch(() => undefined);
    return result;
  };
  const accountHints: HintOverride = (error) => {
    if (error.status === 404) {
      return `Creating an account from here is not available on this API right now. No account was created. Create an account and a key on the website instead: ${LINKS.product} , then set PSYKE_API_KEY in this MCP server's configuration.`;
    }
    if (error.status === 429 && error.code === "throttled") {
      const wait = error.retryAfterSeconds !== undefined ? `Wait at least ${error.retryAfterSeconds} seconds` : "Wait at least a minute";
      return (
        `Too many account requests came from this network address in a short time, so no account was created. ${wait} before calling psyke_create_account again, ` +
        `and do not retry in a loop: refused requests count too. Or create an account and a key on the website: ${LINKS.product}`
      );
    }
    return undefined;
  };

  server.registerTool(
    "psyke_create_account",
    {
      title: "Create a PSYKE account (instant start, no website)",
      description:
        "Create a new PSYKE account with its own API key, without visiting a website, so a first-time user can top up and run a check from here. " +
        "Without confirm_create: true the tool makes no request and returns an explanation of what will be created and where the key will be saved. " +
        "Show that to the user and call again with confirm_create: true only after the user agrees. " +
        "The key is written to a local credentials file (mode 0600) and is never returned or printed; the result holds account_id and key_prefix only. " +
        "The account starts with a zero balance: creating it costs nothing and moves no money. " +
        "Refused with ACCOUNT_ALREADY_CONFIGURED when a key is already configured. There is no idempotency: each confirmed call that succeeds creates another account.",
      inputSchema: {
        confirm_create: z
          .boolean()
          .optional()
          .describe("Must be exactly true to create the account. Omitted or false returns the explanation and creates nothing."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) => serializeAccountCalls(async () => {
      // Strict identity check on the raw argument: nothing but the boolean true creates an account.
      const confirmed = (args as { confirm_create?: unknown }).confirm_create === true;
      const prefixToken = `key-prefix-${randomUUID()}`;
      let reservation: CredentialsReservation | undefined;
      let requestStarted = false;
      try {
        const file = credentialsFile();
        const apiBase = resolveBaseUrl(baseUrl);

        // 1. Is a key already configured? Decided locally; no request is made for it.
        let configured: Record<string, unknown> | undefined;
        let reveal: Record<string, string> | undefined;
        let blocker: unknown;
        /** The saved key belongs to another base URL: it is configured, but this server will not use it as set up now. */
        let otherBaseUrl = false;
        if (envKey) {
          configured = { key_source: "PSYKE_API_KEY environment variable" };
        } else {
          try {
            const stored = await readCredentials(file);
            if (stored) {
              knownKeys.add(stored.api_key);
              const shown = displayKeyPrefix(stored.api_key, stored.key_prefix);
              if (shown !== null) reveal = { [prefixToken]: shown };
              let issuedBy: string | null;
              try {
                issuedBy = resolveBaseUrl(stored.base_url);
              } catch {
                issuedBy = null;
              }
              otherBaseUrl = issuedBy !== apiBase;
              configured = {
                key_source: "credentials file",
                credentials_file: file,
                account_id: stored.account_id || null,
                key_prefix: shown !== null ? prefixToken : null,
                api_base_url: stored.base_url,
                ...(otherBaseUrl ? { usable_with_current_base_url: false, current_api_base_url: apiBase } : {}),
              };
            }
          } catch (error) {
            // A file is there but must not or cannot be used. It may hold a key, so it is never replaced.
            blocker = error;
          }
        }

        // 2. An account created earlier in this session whose key could not be saved: saving it comes before anything new.
        if (!configured && blocker === undefined && unsaved) {
          const pending = unsaved;
          const shown = displayKeyPrefix(pending.credentials.api_key, pending.credentials.key_prefix);
          const pendingReveal = shown !== null ? { [prefixToken]: shown } : undefined;
          const about = { account_id: pending.credentials.account_id || null, key_prefix: shown !== null ? prefixToken : null, credentials_file: file, fallback_file: pending.fallbackFile };
          if (!confirmed) {
            return ok(
              {
                dry_run: true,
                account_created: false,
                requests_made: 0,
                unsaved_account: about,
                next_step:
                  "An account was created earlier in this session but its key is not in the credentials file yet. " +
                  "Call psyke_create_account with confirm_create: true to save that key to credentials_file. No new account is created and no request is made.",
              },
              pendingReveal,
            );
          }
          try {
            reservation = await reserveCredentialsFile(file);
            await reservation.commit(pending.credentials);
          } catch (error) {
            return fail(
              {
                error: describeError(error),
                account_created: false,
                key_saved: false,
                requests_made: 0,
                unsaved_account: about,
                next_step:
                  "The key of the account created earlier is still not saved in the credentials file. It keeps working until this server stops. " +
                  `Fix the problem in error (or set ${CREDENTIALS_ENV} to a writable absolute path and restart after moving fallback_file there) and call again.`,
              },
              pendingReveal,
            );
          }
          if (pending.fallbackFile) await fs.unlink(pending.fallbackFile).catch(() => undefined);
          unsaved = undefined;
          return ok(
            {
              dry_run: false,
              account_created: false,
              key_saved: true,
              requests_made: 0,
              account_id: about.account_id,
              key_prefix: about.key_prefix,
              credentials_file: file,
              note: "The key of the account created earlier in this session is now saved in credentials_file (mode 0600). No new account was created.",
              recovery_warning: RECOVERY_WARNING,
              next_step: "Top up with psyke_create_topup, or link the account to a web account with psyke_link_web_account.",
            },
            pendingReveal,
          );
        }

        // 3. The guard: without confirm_create === true nothing is requested.
        if (!confirmed) {
          if (blocker !== undefined) {
            return ok({
              dry_run: true,
              account_created: false,
              requests_made: 0,
              can_create: false,
              blocked_by: describeError(blocker),
              credentials_file: file,
              next_step:
                "Something already exists at credentials_file and it cannot be used as it is (see blocked_by). It may hold the key of an existing account, so it is never replaced. " +
                "Fix it as blocked_by says, and the existing account works again. Only move the file away if the user wants a new, separate account.",
            });
          }
          if (configured) {
            return ok(
              {
                dry_run: true,
                account_created: false,
                requests_made: 0,
                already_configured: true,
                configured,
                next_step: otherBaseUrl
                  ? `A credentials file already exists, for an account at ${String(configured.api_base_url)}. This server is set to ${apiBase}, so that key is not used and the tools that need a key refuse (CREDENTIALS_BASE_URL_MISMATCH). ` +
                    "The file is never replaced, so with confirm_create: true this tool would refuse with ACCOUNT_ALREADY_CONFIGURED. " +
                    `Remove PSYKE_API_BASE_URL (or set it back) to use the saved account, or set ${CREDENTIALS_ENV} to another absolute path to create a separate account for this API.`
                  : "An API key is already configured, so there is nothing to create: the other tools work now (psyke_get_balance shows the wallet). " +
                    "With confirm_create: true this tool would refuse with ACCOUNT_ALREADY_CONFIGURED.",
              },
              reveal,
            );
          }
          return ok({
            dry_run: true,
            account_created: false,
            requests_made: 0,
            already_configured: false,
            what_will_happen: [
              `One request is sent to ${apiBase}/accounts. It creates a new PSYKE account with a zero USD balance and one API key. It costs nothing and moves no money.`,
              `The API key is saved to ${file} (file mode 0600, readable by this user only). It is not shown in the conversation; the result contains account_id and key_prefix only.`,
              "From then on the tools that need a key use the saved one automatically. No client configuration change and no restart is needed.",
              "No email address, password or other personal detail is asked for or sent.",
            ],
            credentials_file: file,
            api_base_url: apiBase,
            minimum_topup_usd: INDICATIVE_MIN_TOPUP_USD,
            minimum_topup_note: "Indicative. The created account and psyke_topup_quote report the current minimum and maximum top-up.",
            recovery_warning: RECOVERY_WARNING,
            alternative: `To use an account made on the website instead, get a key at ${LINKS.product} and set PSYKE_API_KEY.`,
            next_step:
              "Nothing was created. Explain the points above to the user, including recovery_warning. Only after the user agrees, call psyke_create_account with confirm_create: true.",
          });
        }

        // 4. Confirmed. Refuse when a key or a credentials file exists, before any request.
        if (blocker !== undefined) {
          return failure(blocker, {
            account_created: false,
            requests_made: 0,
            credentials_file: file,
            next_step:
              "No request was made and no account was created. Something already exists at credentials_file and it is never replaced, because it may hold the key of an existing account. " +
              "Fix it as error says. Only move the file away if the user wants a new, separate account.",
          });
        }
        if (configured) {
          return fail(
            {
              error: {
                code: "ACCOUNT_ALREADY_CONFIGURED",
                http_status: null,
                message: otherBaseUrl
                  ? `A credentials file with the key of an account at ${String(configured.api_base_url)} already exists, so no account was created and no request was made. ` +
                    `That key is not used while this server is set to ${apiBase}, and the file is never replaced.`
                  : "An API key is already configured, so no account was created and no request was made. The other tools work with the configured key.",
                retry_after_seconds: null,
              },
              account_created: false,
              requests_made: 0,
              configured,
              next_step: otherBaseUrl
                ? `Remove PSYKE_API_BASE_URL (or set it back) to use the saved account. To create a separate account for ${apiBase}, set ${CREDENTIALS_ENV} to another absolute path and call again; do not delete credentials_file, it holds the only copy of that key.`
                : envKey
                ? "Use the configured account. To create a separate one, remove PSYKE_API_KEY from this MCP server's configuration, restart the client and call again."
                : "Use the configured account. To create a separate one, first move credentials_file somewhere safe (it holds the only copy of that account's key; do not delete it while the account has a balance), then call again.",
            },
            reveal,
          );
        }

        // 5. Make sure the key can be stored before the server is asked to issue one.
        reservation = await reserveCredentialsFile(file);
        const client = makeClient();

        // The one request that creates an account. It is anonymous: no key is sent.
        requestStarted = true;
        const account = await client.createAccount(`${SERVER_NAME}/${version}`.slice(0, 64));
        knownKeys.add(account.api_key);
        const credentials: StoredCredentials = {
          api_key: account.api_key,
          account_id: account.account_id,
          key_prefix: account.key_prefix,
          created_at: new Date().toISOString(),
          base_url: apiBase,
        };
        const shown = displayKeyPrefix(account.api_key, account.key_prefix);
        const createdReveal = shown !== null ? { [prefixToken]: shown } : undefined;
        const created = {
          account_id: account.account_id,
          key_prefix: shown !== null ? prefixToken : null,
          balance: account.balance,
          currency: account.currency,
          min_topup_usd: account.min_topup_usd || null,
          max_topup_usd: account.max_topup_usd || null,
          supported_pay_currencies: account.supported_pay_currencies,
          api_base_url: apiBase,
        };

        // 6. Save the key before anything is returned.
        let writeError: unknown;
        try {
          await reservation.commit(credentials);
        } catch (error) {
          writeError = error;
        }
        if (writeError === undefined) {
          return ok(
            {
              dry_run: false,
              account_created: true,
              key_saved: true,
              ...created,
              credentials_file: file,
              note: "The API key was saved to credentials_file (mode 0600) and is used automatically from now on. It is deliberately not shown here.",
              recovery_warning: RECOVERY_WARNING,
              next_step:
                `The balance is 0. Ask the user how much to add (at least ${account.min_topup_usd || INDICATIVE_MIN_TOPUP_USD} USD) and in which of supported_pay_currencies, ` +
                "then call psyke_create_topup without confirm_create for a quote. Linking a web account with psyke_link_web_account first makes the account recoverable.",
            },
            createdReveal,
          );
        }

        // Another process wrote a credentials file while this account was being created. That file is kept
        // and stays the configured account; the account of this call is an extra, empty one.
        if (writeError instanceof CredentialsError && writeError.code === "CREDENTIALS_FILE_EXISTS") {
          let extraFile: string | null = null;
          try {
            extraFile = await writeFallbackCredentials(credentials, deps.tmpDir);
          } catch {
            extraFile = null;
          }
          return ok(
            {
              warning:
                `ACTION NEEDED. A SECOND ACCOUNT WAS CREATED. While this account was being created, a credentials file appeared at ${file} ` +
                "(another PSYKE MCP server on this machine probably created an account at the same moment). That file was not replaced and stays the account this server uses. " +
                (extraFile !== null
                  ? `The key of the extra account from this call was saved to the temporary file ${extraFile} (mode 0600).`
                  : "The key of the extra account from this call could not be saved and is lost; the account is empty, so nothing else is lost."),
              dry_run: false,
              account_created: true,
              key_saved: extraFile !== null ? "extra_account_in_fallback_file" : false,
              extra_account: created,
              credentials_file: file,
              fallback_file: extraFile,
              next_step:
                "Tell the user. Use the account in credentials_file (psyke_get_balance shows it). The extra account is empty and can be ignored: delete fallback_file. " +
                `Do not move fallback_file over credentials_file, because that would destroy the key of the other account. To keep the extra account, move fallback_file to a private place and point ${CREDENTIALS_ENV} at it when it is needed.`,
            },
            createdReveal,
          );
        }

        // The server created the account but the key is not in the credentials file. Keep it usable and say so loudly.
        unsaved = { credentials, fallbackFile: null };
        try {
          unsaved.fallbackFile = await writeFallbackCredentials(credentials, deps.tmpDir);
        } catch {
          // Reported below: the key then exists in memory only.
        }
        if (unsaved.fallbackFile !== null) {
          return ok(
            {
              warning:
                `ACTION NEEDED. THE ACCOUNT WAS CREATED BUT ITS KEY COULD NOT BE SAVED TO ${file}. ` +
                `The key was saved to the temporary file ${unsaved.fallbackFile} (mode 0600) instead. The system may delete temporary files, ` +
                "and this server does not read that file when it starts again, so the key is not safe yet.",
              dry_run: false,
              account_created: true,
              key_saved: "fallback_file_only",
              ...created,
              credentials_file: file,
              fallback_file: unsaved.fallbackFile,
              credentials_file_error: describeError(writeError),
              recovery_warning: RECOVERY_WARNING,
              next_step:
                "Tell the user now. The key works in this session until the server stops. To make it permanent, do one of these: " +
                "(1) fix the problem in credentials_file_error and call psyke_create_account with confirm_create: true again, which saves this same key to credentials_file, creates no new account and removes the temporary file; " +
                `(2) move the temporary file into place: mv "${unsaved.fallbackFile}" "${file}" ; ` +
                `(3) move it to any private location and set ${CREDENTIALS_ENV} to that absolute path in this MCP server's configuration. Do not top up before one of these is done.`,
            },
            createdReveal,
          );
        }
        return fail(
          {
            error: {
              code: "CREDENTIALS_WRITE_FAILED",
              http_status: null,
              message:
                `THE ACCOUNT WAS CREATED BUT ITS KEY COULD NOT BE SAVED ANYWHERE: not to ${file} and not to a temporary file. ` +
                "The key now exists only in the memory of this running server and is lost when the server stops.",
              retry_after_seconds: null,
            },
            account_created: true,
            key_saved: false,
            ...created,
            credentials_file: file,
            credentials_file_error: describeError(writeError),
            next_step:
              "Tell the user now, and do not top up yet. The key works until this server stops. Before that, either free disk space or fix the permissions and call psyke_create_account " +
              "with confirm_create: true again (it saves this same key and creates no new account), or call psyke_link_web_account so the account is attached to a web login. " +
              "If the server stops first, the account is lost; it is empty, so no money is lost, and a new one can be created.",
          },
          createdReveal,
        );
      } catch (error) {
        await reservation?.abort();
        if (!requestStarted) return failure(error, { account_created: false, requests_made: 0 });
        // Only an answer from the API itself proves that no account exists. A 404 means the endpoint is not there at all.
        const definite =
          error instanceof PsykeApiError &&
          error.kind === "http" &&
          (error.status === 404 || (!error.code.startsWith("HTTP_") && ((error.status >= 400 && error.status < 500) || error.code === "ACCOUNT_UNAVAILABLE")));
        if (definite) return failure(error, { account_created: false, key_saved: false }, accountHints);
        return failure(
          error,
          {
            account_created: "unknown",
            key_saved: false,
            money_moved: false,
            next_step:
              "The request may or may not have reached the server, so an account may or may not exist. If one exists it is empty and its key was never received, " +
              "so nobody can use it and nothing is lost: no money was involved. Calling psyke_create_account with confirm_create: true again is harmless: " +
              "it creates a new, empty account and saves its key. Try once, not in a loop: account requests are rate limited per network address.",
          },
          accountHints,
        );
      }
    }),
  );

  // -- psyke_topup_quote ----------------------------------------------------
  server.registerTool(
    "psyke_topup_quote",
    {
      title: "Quote a wallet top-up",
      description:
        "Estimate what a wallet top-up costs in a pay currency: the estimated amount to pay for usd_amount, the minimum and maximum top-up in USD and whether the amount is allowed. " +
        "Read-only: creates no invoice and moves no money. The exact amount is fixed when the invoice is created. Requires an API key.",
      inputSchema: {
        pay_currency: z.string().min(1).max(32).describe("Currency to pay in, a code from supported_pay_currencies, for example usdttrc20."),
        usd_amount: z.number().positive().max(1_000_000).optional().describe("USD to add to the wallet, at most 2 decimal places. Omit to read only the limits."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const payCurrency = payCurrencyCode(args.pay_currency);
        const usdAmount = args.usd_amount !== undefined ? usdAmountString(args.usd_amount) : undefined;
        const quote = await makeClient(auth.key).quoteTopup({ payCurrency, usdAmount });
        return ok({
          ...quote,
          invoice_created: false,
          note: "Estimate only. The exact pay_amount is fixed when the invoice is created with psyke_create_topup.",
          next_step:
            quote.amount_allowed === false
              ? `This amount is outside the allowed range (${quote.min_topup_usd} to ${quote.max_topup_usd} USD). Choose an amount inside it.`
              : "To create the invoice, call psyke_create_topup with usd_amount, pay_currency and confirm_create: true after the user approves.",
        });
      } catch (error) {
        return failure(error, { invoice_created: false });
      }
    },
  );

  // -- psyke_create_topup ---------------------------------------------------
  server.registerTool(
    "psyke_create_topup",
    {
      title: "Create a wallet top-up invoice",
      description:
        "Create a crypto payment invoice that adds usd_amount to the prepaid wallet once it is paid. " +
        "Creating the invoice moves no money by itself: the user pays it from their own wallet, and this server cannot send payments. " +
        "Without confirm_create: true the tool only returns a quote (dry run) and creates nothing. Show the quote to the user and call again with confirm_create: true after the user approves. " +
        "The result gives pay_address, pay_amount, pay_currency and network: the user must send exactly that currency on that network. " +
        "There is no idempotency: each confirmed call that succeeds creates another invoice. " +
        "Create an invoice only when the user is going to pay it: an invoice cannot be cancelled, and unpaid invoices count against a limit (TOO_MANY_OPEN_TOPUPS) " +
        "that blocks new ones for up to 24 hours. To pay an invoice that already exists, read it again with psyke_get_topup instead of creating another. Requires an API key.",
      inputSchema: {
        usd_amount: z.number().positive().max(1_000_000).describe("USD to add to the wallet, at most 2 decimal places."),
        pay_currency: z.string().min(1).max(32).describe("Currency to pay in, a code from supported_pay_currencies, for example usdttrc20."),
        confirm_create: z
          .boolean()
          .optional()
          .describe("Must be exactly true to create the invoice. Omitted or false returns a quote and creates nothing."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      // Strict identity check on the raw argument: nothing but the boolean true creates an invoice.
      const confirmed = (args as { confirm_create?: unknown }).confirm_create === true;
      let postStarted = false;
      try {
        const usdAmount = usdAmountString(args.usd_amount);
        const payCurrency = payCurrencyCode(args.pay_currency);
        const client = makeClient(auth.key);

        if (!confirmed) {
          const quote = await client.quoteTopup({ payCurrency, usdAmount });
          return ok({
            dry_run: true,
            invoice_created: false,
            money_moved: false,
            quote,
            note: "Estimate only. The exact pay_amount is fixed when the invoice is created.",
            next_step:
              quote.amount_allowed === false
                ? `Nothing was created. ${usdAmount} USD is outside the allowed range (${quote.min_topup_usd} to ${quote.max_topup_usd} USD). Ask the user for an amount inside it.`
                : "Nothing was created. Show this quote to the user. Only after the user approves and intends to pay, call psyke_create_topup again with the same usd_amount and pay_currency plus confirm_create: true. " +
                  "An invoice cannot be cancelled and unpaid invoices count against a limit, so do not create one the user will not pay.",
          });
        }

        postStarted = true;
        const invoice = await client.createTopup({ usdAmount, payCurrency });
        const currency = invoice.pay_currency || payCurrency;
        const amountText = invoice.pay_amount !== null ? `exactly ${invoice.pay_amount} ${currency}` : `exactly the ${currency} amount shown at invoice_url`;
        const networkText =
          invoice.network !== null
            ? `on the ${invoice.network} network`
            : "on the network this pay_currency code names (the API did not name it separately; check invoice_url if in doubt)";
        return ok({
          dry_run: false,
          invoice_created: true,
          money_moved: false,
          topup_id: invoice.topup_id,
          status: invoice.status,
          usd_amount: invoice.usd_amount,
          pay_address: invoice.pay_address,
          pay_amount: invoice.pay_amount,
          pay_currency: invoice.pay_currency,
          network: invoice.network,
          expires_at: invoice.expires_at,
          invoice_url: invoice.invoice_url,
          warning:
            `Send ${amountText} to pay_address, ${networkText}. A different coin, a different network or a smaller amount can be lost or left uncredited. ` +
            "Transfer fees come on top, so the full amount must arrive. " +
            (invoice.expires_at !== null ? `Pay before ${invoice.expires_at}; do not pay an expired invoice.` : "Pay soon; an invoice expires, and an expired invoice must not be paid."),
          note: "Creating this invoice moved no money. Nothing is credited until the user sends the payment from their own wallet and it is confirmed. This server cannot send payments.",
          next_step:
            `Show pay_address, pay_amount, pay_currency, network and the warning to the user exactly as given. After the user has paid, call psyke_get_topup with topup_id "${invoice.topup_id}" ` +
            "every 30 to 60 seconds until credited is true. Do not create another invoice for this payment: read this one again with psyke_get_topup.",
        });
      } catch (error) {
        if (!postStarted) return failure(error, { invoice_created: false, money_moved: false });
        const definite = error instanceof PsykeApiError && error.kind === "http" && !error.code.startsWith("HTTP_");
        if (definite) return failure(error, { invoice_created: false, money_moved: false });
        return failure(error, {
          invoice_created: "unknown",
          money_moved: false,
          next_step:
            "The request may or may not have reached the server, so an invoice may or may not exist. No money has moved either way: an invoice is only a request for payment, " +
            "and an unpaid one simply expires. No payment address was received, so there is nothing to pay. Calling psyke_create_topup again creates a new invoice; pay only an invoice whose address this tool returned. " +
            "Try again once, not repeatedly: an invoice that was created counts against the limit of unpaid top-ups even though its id was not received.",
        });
      }
    },
  );

  // -- psyke_get_topup ------------------------------------------------------
  server.registerTool(
    "psyke_get_topup",
    {
      title: "Get top-up status",
      description:
        "Poll one top-up: whether the wallet was credited (credited, the deciding field), credited_usd (it can be less than usd_amount when only part of the payment arrived), the wallet balance and the payment status " +
        "(waiting, confirming, confirmed, sending, partially_paid, finished, failed, refunded, expired or canceled). " +
        "Decide on credited, not on status. Poll every 30 to 60 seconds after the user has paid: the payment provider is asked at most once every 5 seconds per top-up, " +
        "so polling faster only returns the same stored answer. Keep polling a top-up the user says they paid, even days later: this poll is what gets a late payment credited. Requires an API key.",
      inputSchema: {
        topup_id: z.string().min(1).max(64).describe("The topup_id returned by psyke_create_topup."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const topupId = args.topup_id.trim();
        if (!isValidTopupId(topupId)) throw new ToolInputError("VALIDATION_ERROR", "topup_id must be the id returned by psyke_create_topup.");
        const topup = await makeClient(auth.key).getTopup(topupId);
        // A payment that arrives in parts is credited in parts: credited is then true while more can still follow.
        const creditedUsd = Number.parseFloat(topup.credited_usd);
        const invoiceUsd = Number.parseFloat(topup.usd_amount);
        const fullyCredited = !topup.credited ? false : Number.isFinite(creditedUsd) && Number.isFinite(invoiceUsd) ? creditedUsd >= invoiceUsd : null;
        const ended = TOPUP_ENDED.has(topup.status);
        const isFinal = ended || (topup.credited && fullyCredited !== false);
        let nextStep: string;
        if (topup.credited && fullyCredited === false) {
          nextStep =
            `Partly credited: ${topup.credited_usd} of ${topup.usd_amount} USD was added and the wallet balance is ${topup.balance} USD. ` +
            (ended
              ? `This top-up is over (${topup.status}), so nothing more will be added by it. Do not send more money to its address; create a new invoice with psyke_create_topup to add more.`
              : "Less than the invoice amount has arrived so far. The rest is credited if it arrives; poll again in 30 to 60 seconds, or continue with the current balance. Do not create another invoice for the same payment.");
        } else if (topup.credited) {
          nextStep =
            `Credited: ${topup.credited_usd} USD was added and the wallet balance is ${topup.balance} USD. Stop polling. ` +
            "Continue with psyke_estimate_cost and psyke_submit_verification.";
        } else if (topup.status === "waiting") {
          nextStep =
            "Not credited. No payment has been seen yet. If the user has not paid, they send exactly pay_amount of pay_currency to pay_address (invoice_url shows the same details). " +
            "If they have paid, the transfer is not visible yet: poll again in 30 to 60 seconds.";
        } else if (TOPUP_IN_PROGRESS.has(topup.status)) {
          nextStep = "Not credited yet. A payment was seen and is being confirmed. Do not pay again. Poll again in 30 to 60 seconds; the wallet is credited when credited becomes true.";
        } else if (topup.status === "partially_paid") {
          nextStep =
            "Not credited. Less than the invoice amount has arrived. Do not create another invoice for the same payment. " +
            "Check invoice_url for what is missing, or contact PSYKE support with this topup_id.";
        } else if (TOPUP_ENDED.has(topup.status)) {
          nextStep =
            `Not credited, and this top-up is over (${topup.status}). Do not send money to its address. To add balance, create a new invoice with psyke_create_topup. ` +
            "If the user did pay this invoice, contact PSYKE support with this topup_id.";
        } else {
          nextStep = "Not credited yet. Poll again in 30 to 60 seconds.";
        }
        return ok({
          topup_id: topup.topup_id,
          credited: topup.credited,
          credited_usd: topup.credited_usd,
          fully_credited: fullyCredited,
          balance: topup.balance,
          currency: "USD",
          status: topup.status,
          is_final: isFinal,
          usd_amount: topup.usd_amount,
          pay_currency: topup.pay_currency,
          pay_amount: topup.pay_amount,
          pay_address: topup.pay_address,
          invoice_url: topup.invoice_url,
          created_at: topup.created_at,
          ...(isFinal ? {} : { poll_interval: TOPUP_POLL_NOTE }),
          next_step: nextStep,
        });
      } catch (error) {
        return failure(error, {}, (e) =>
          e.code === "NOT_FOUND" ? "No top-up with this id exists for this API key. Use the topup_id returned by psyke_create_topup." : undefined,
        );
      }
    },
  );

  // -- psyke_link_web_account ----------------------------------------------
  server.registerTool(
    "psyke_link_web_account",
    {
      title: "Link the account to a web account",
      description:
        "Get a one-time link that attaches an account made with psyke_create_account to one web login at p-syke.com. " +
        "This is the recovery path: once linked, the account and its balance stay reachable from the website even if the local credentials file is lost. " +
        "The user opens link_url in a browser while signed in at p-syke.com. The link is single use and expires after 15 minutes; while it is unused or expired, a new call gives a new link and invalidates the older one. " +
        "An account links once, to exactly one web user: after the link was used no further link can be issued (ALREADY_LINKED) and the account is managed at https://p-syke.com/ . " +
        "Works only for accounts created with psyke_create_account, and only with the key that tool saved: a PSYKE_API_KEY created on the website or a replacement key is refused (LINK_KEY_NOT_ALLOWED), " +
        "so link before replacing the key. Requires an API key.",
      inputSchema: {
        lang: z
          .string()
          .regex(/^[A-Za-z]{2}(-[A-Za-z]{2})?$/)
          .optional()
          .describe("Language of the page the link opens, for example en or ko. Default en."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const auth = await resolveKey();
      if (auth.kind !== "key") return keyFailure(auth);
      try {
        const link = await makeClient(auth.key).createLinkCode(args.lang?.trim().toLowerCase());
        const minutes = Math.max(1, Math.round(link.expires_in / 60));
        return ok({
          link_url: link.link_url,
          expires_at: link.expires_at,
          expires_in_seconds: link.expires_in,
          single_use: true,
          instructions:
            `Give link_url to the user. They open it in a browser while signed in at https://p-syke.com/ (they can sign up there first, then open the link). ` +
            `The link works once and expires in ${minutes} minutes. The first signed-in person who opens it becomes the one web owner of this account, for good: the account links once, to one web user, and this cannot be repeated for someone else. So it must not be shared with anyone but the user.`,
          next_step:
            "After the user has opened the link, the account is linked to that one web account and is managed at https://p-syke.com/ ; the saved API key keeps working. " +
            "No further link can be issued after that (psyke_link_web_account then answers ALREADY_LINKED). " +
            "If the link expired or was lost before it was used, call psyke_link_web_account again for a new one; the older one then stops working.",
        });
      } catch (error) {
        const answered = error instanceof PsykeApiError && error.kind === "http" && !error.code.startsWith("HTTP_");
        if (answered) return failure(error, { link_created: false });
        return failure(error, {
          link_created: "unknown",
          next_step: "No link was received. Calling psyke_link_web_account again is safe: a new link invalidates any older unused one, and nothing else changes. Linking itself happens once, when the user opens a link.",
        });
      }
    },
  );

  return server;
}
