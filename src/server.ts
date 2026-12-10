/**
 * MCP tool registration for psyke-mcp-server.
 *
 * Safety properties kept by this file:
 * - psyke_submit_verification only sends POST /orders when `confirm_charge`
 *   is exactly `true`; otherwise it returns a dry-run estimate.
 * - psyke_get_result never returns more than 200 preview rows and writes the
 *   full file only to an explicit, validated `output_path`.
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
import { PsykeApiError, PsykeClient, isValidIdempotencyKey, isValidOrderId, redactSecrets } from "./client.js";
import type { CountryInfo, FetchLike } from "./client.js";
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
  /** Environment to read PSYKE_API_KEY and PSYKE_API_BASE_URL from. Defaults to process.env. */
  env?: Record<string, string | undefined>;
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

function hintFor(error: PsykeApiError): string {
  if (error.status === 401) {
    return `The API key was rejected. Check PSYKE_API_KEY in this MCP server's configuration. See ${LINKS.product} and ${LINKS.docs}.`;
  }
  if (error.status === 429) {
    return error.retryAfterSeconds !== undefined
      ? `Rate limited. Wait at least ${error.retryAfterSeconds} seconds before calling again.`
      : "Rate limited. Wait before calling again.";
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
      return "The wallet balance does not cover this order. Nothing was charged. Top up, then submit again.";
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
    case "TIMEOUT":
      return "The request timed out. Try again later.";
    case "NETWORK_ERROR":
      return "The PSYKE API could not be reached. Check the network connection and PSYKE_API_BASE_URL.";
    case "INVALID_BASE_URL":
    case "INVALID_API_KEY_FORMAT":
      return "Fix this MCP server's environment configuration and restart the client.";
    default:
      return error.status >= 500 ? "The PSYKE API had a server error. Try again later." : "See the API reference at " + LINKS.docs + ".";
  }
}

function errorPayload(error: PsykeApiError): Record<string, unknown> {
  return {
    code: error.code,
    http_status: error.status || null,
    message: error.message,
    retry_after_seconds: error.retryAfterSeconds ?? null,
    hint: hintFor(error),
  };
}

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
  const apiKey = (env.PSYKE_API_KEY ?? "").trim();
  const baseUrl = env.PSYKE_API_BASE_URL;
  const version = deps.version ?? "0.0.0";

  const redact = (text: string): string => redactSecrets(text, apiKey || undefined);

  /** Like `ok`, but prints each row of `rows` on one line instead of one line per cell. */
  const okWithCompactRows = (payload: Record<string, unknown>, rowsKey: string, rows: unknown[][]): CallToolResult => {
    const token = `rows-${randomUUID()}`;
    const pretty = JSON.stringify({ ...payload, [rowsKey]: token }, null, 2);
    const body = rows.length === 0 ? "[]" : `[\n${rows.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`;
    return { content: [{ type: "text", text: redact(pretty.replace(`"${token}"`, () => body)) }] };
  };
  const ok = (payload: unknown): CallToolResult => ({
    content: [{ type: "text", text: redact(JSON.stringify(payload, null, 2)) }],
  });
  const fail = (payload: unknown): CallToolResult => ({
    isError: true,
    content: [{ type: "text", text: redact(JSON.stringify(payload, null, 2)) }],
  });
  const noKey = (): CallToolResult =>
    fail({
      error: {
        code: "API_KEY_REQUIRED",
        message: NO_KEY_MESSAGE,
        product: LINKS.product,
        docs: LINKS.docs,
        keyless_tools: ["psyke_format_e164", "psyke_estimate_cost"],
      },
    });

  const failure = (error: unknown, extra: Record<string, unknown> = {}): CallToolResult => {
    if (error instanceof PsykeApiError) return fail({ error: errorPayload(error), ...extra });
    if (error instanceof ToolInputError) {
      return fail({ error: { code: error.code, http_status: null, message: error.message, retry_after_seconds: null }, ...extra });
    }
    const message = error instanceof Error ? error.message : String(error);
    return fail({ error: { code: "INTERNAL_ERROR", http_status: null, message: message.slice(0, 500), retry_after_seconds: null }, ...extra });
  };

  /** Builds the API client, or throws a PsykeApiError describing the configuration problem. */
  const makeClient = (): PsykeClient =>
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
        "The other tools need PSYKE_API_KEY. psyke_submit_verification spends prepaid wallet balance: call it without " +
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
        "(the list is cleaned and de-duplicated first, as in psyke_format_e164). Uses the live price when PSYKE_API_KEY is set; " +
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
        if (apiKey) {
          try {
            const services = await makeClient().listServices();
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
            liveProblem = errorPayload(error);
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
        "List the live service catalog: service codes (for example tg-active, ws-registered), the platform each one checks and the current price_per_number in USD. Requires PSYKE_API_KEY.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      if (!apiKey) return noKey();
      try {
        const services = await makeClient().listServices();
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
        "Optional query filters by code, name or calling code. Requires PSYKE_API_KEY.",
      inputSchema: {
        query: z.string().max(64).optional().describe("Case-insensitive filter on code or name, or a calling code such as 82 or +82."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!apiKey) return noKey();
      try {
        const all = await makeClient().listCountries();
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
      description: "Return the prepaid wallet balance (token_balance, a decimal string) and currency (USD) of the workspace that owns the API key. Requires PSYKE_API_KEY.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      if (!apiKey) return noKey();
      try {
        return ok(await makeClient().getBalance());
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
        `Minimum ${MIN_ORDER_NUMBERS} valid, unique numbers. Requires PSYKE_API_KEY.`,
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
      if (!apiKey) return noKey();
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
        const client = makeClient();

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
            wallet = { error: error instanceof PsykeApiError ? errorPayload(error) : { code: "INTERNAL_ERROR" } };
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
        "Poll every 30 to 60 seconds until status is completed or failed. A failed order is refunded. Requires PSYKE_API_KEY.",
      inputSchema: {
        order_id: z.string().min(1).max(64).describe("The order_id returned by psyke_submit_verification."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      if (!apiKey) return noKey();
      try {
        const orderId = args.order_id.trim();
        if (!isValidOrderId(orderId)) throw new ToolInputError("VALIDATION_ERROR", "order_id must be the id returned by psyke_submit_verification.");
        const order = await makeClient().getOrder(orderId);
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
        "An existing file is never replaced unless overwrite is true. Before completion the API answers NOT_READY: poll psyke_get_order instead. Requires PSYKE_API_KEY.",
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
      if (!apiKey) return noKey();
      let tempPath: string | undefined;
      let tempHandle: fs.FileHandle | undefined;
      try {
        const orderId = args.order_id.trim();
        if (!isValidOrderId(orderId)) throw new ToolInputError("VALIDATION_ERROR", "order_id must be the id returned by psyke_submit_verification.");
        const requested = args.preview_rows ?? DEFAULT_PREVIEW_ROWS;
        const previewRows = Math.max(0, Math.min(MAX_PREVIEW_ROWS, Math.trunc(requested)));
        const out = args.output_path !== undefined ? await prepareOutputPath(args.output_path, args.overwrite === true) : undefined;
        const client = makeClient();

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

  return server;
}
