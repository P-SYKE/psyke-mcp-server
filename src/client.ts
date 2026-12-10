/**
 * Typed fetch client for the PSYKE API (https://api.p-syke.com/api/reseller).
 *
 * - Every request carries the API key in the `X-Reseller-API-Key` header,
 *   except `POST /accounts`, which is anonymous and is sent without it.
 * - Every request has a timeout that also covers reading the body.
 * - Redirects are refused, so the key is never forwarded to another host.
 * - Upstream errors become `PsykeApiError` with `code`, `message`, HTTP status
 *   and `retryAfterSeconds`.
 * - Nothing here retries. `POST /orders` charges the wallet, so a retry is the
 *   caller's decision and must reuse the same Idempotency-Key. `POST /accounts`
 *   and `POST /topups` have no idempotency key: a repeat creates a second one.
 */
import { DEFAULT_BASE_URL, MAX_IDEMPOTENCY_KEY_LENGTH } from "./catalog.js";
import type { ServiceInfo } from "./catalog.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CountryInfo {
  code: string;
  name: string;
  /** Country calling code, digits only. */
  area_code: string;
}

export interface Balance {
  token_balance: string;
  currency: string;
}

export interface OrderSubmission {
  order_id: string;
  status: string;
  service_code: string;
  country: string;
  input_count: number;
  cost: string;
  wallet_balance_after: string;
  replayed?: boolean;
}

export interface Order {
  order_id: string;
  status: string;
  service_code: string;
  country: string;
  input_count: number;
  result_count: number;
  result_suspect: boolean;
  created_at: string;
  completed_at: string | null;
  failure_message: string;
}

export interface ResultDownload {
  contentType: string;
  /** File name suggested by the server. Informational only; never used as a path. */
  fileName: string | null;
  totalBytes: number;
}

/** POST /accounts. `api_key` is shown by the API once and must never be printed. */
export interface AccountCreation {
  account_id: string;
  api_key: string;
  key_prefix: string;
  balance: string;
  currency: string;
  min_topup_usd: string;
  max_topup_usd: string;
  supported_pay_currencies: string[];
}

export interface TopupQuote {
  pay_currency: string;
  usd_amount: string | null;
  estimated_pay_amount: string | null;
  min_topup_usd: string;
  max_topup_usd: string;
  amount_allowed: boolean | null;
}

export interface TopupInvoice {
  topup_id: string;
  status: string;
  usd_amount: string;
  pay_currency: string;
  pay_amount: string | null;
  pay_address: string;
  invoice_url: string | null;
  network: string | null;
  expires_at: string | null;
}

export interface TopupStatus {
  topup_id: string;
  status: string;
  usd_amount: string;
  pay_currency: string;
  pay_amount: string | null;
  pay_address: string;
  invoice_url: string | null;
  /** The deciding field: true once the wallet was credited. */
  credited: boolean;
  credited_usd: string;
  balance: string;
  created_at: string;
}

export interface LinkCode {
  link_url: string;
  expires_at: string;
  expires_in: number;
}

export type ErrorKind = "http" | "timeout" | "network" | "invalid_response" | "config" | "local_io";

export class PsykeApiError extends Error {
  readonly kind: ErrorKind;
  /** HTTP status, or 0 when no response was received. */
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  /** Whitelisted extra fields of an API error body (limits and supported currencies). */
  readonly details: Record<string, unknown> | undefined;

  constructor(args: { kind: ErrorKind; status: number; code: string; message: string; retryAfterSeconds?: number; details?: Record<string, unknown> }) {
    super(args.message);
    this.name = "PsykeApiError";
    this.kind = args.kind;
    this.status = args.status;
    this.code = args.code;
    this.retryAfterSeconds = args.retryAfterSeconds;
    this.details = args.details;
  }
}

const KEY_PATTERN = /rsl_live_[A-Za-z0-9_\-]+/g;

/**
 * Removes the API key from any text. The configured key is replaced wherever
 * it appears, and so is anything else shaped like a key.
 */
export function redactSecrets(text: string, apiKey?: string): string {
  let out = text;
  if (apiKey && apiKey.length >= 4) out = out.split(apiKey).join("[REDACTED]");
  return out.replace(KEY_PATTERN, "[REDACTED]");
}

/** Returns a problem description, or null when the key is well formed. */
export function describeKeyProblem(apiKey: string): string | null {
  if (!/^[\x21-\x7e]+$/.test(apiKey)) return "PSYKE_API_KEY contains whitespace or non-printable characters.";
  if (!apiKey.startsWith("rsl_live_") || apiKey.length < 16) {
    return "PSYKE_API_KEY is not a PSYKE API key (keys start with rsl_live_ and are at least 16 characters long).";
  }
  return null;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Validates PSYKE_API_BASE_URL. HTTPS is required (plain HTTP is accepted for
 * loopback hosts only, for local testing) so the key never travels in clear text.
 */
export function resolveBaseUrl(raw: string | undefined): string {
  const value = (raw ?? "").trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PsykeApiError({ kind: "config", status: 0, code: "INVALID_BASE_URL", message: "PSYKE_API_BASE_URL is not a valid URL." });
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new PsykeApiError({ kind: "config", status: 0, code: "INVALID_BASE_URL", message: "PSYKE_API_BASE_URL must use https (http is accepted for localhost only)." });
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PsykeApiError({ kind: "config", status: 0, code: "INVALID_BASE_URL", message: "PSYKE_API_BASE_URL must not contain credentials, a query string or a fragment." });
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const ORDER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidOrderId(orderId: string): boolean {
  return ORDER_ID_PATTERN.test(orderId);
}

/** An Idempotency-Key must be 1 to 64 printable ASCII characters without leading or trailing spaces. */
export function isValidIdempotencyKey(key: string): boolean {
  return key.length >= 1 && key.length <= MAX_IDEMPOTENCY_KEY_LENGTH && /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(key);
}

const TOPUP_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidTopupId(topupId: string): boolean {
  return TOPUP_ID_PATTERN.test(topupId);
}

function nullableString(value: unknown): string | null {
  if (typeof value === "string") return value === "" ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, 100) : [];
}

export interface ClientOptions {
  /** Omit for an anonymous client, which can only call `createAccount`. */
  apiKey?: string;
  baseUrl?: string;
  fetch?: FetchLike;
  /** Timeout for JSON requests. */
  timeoutMs?: number;
  /** Timeout for the upload in POST /orders. */
  uploadTimeoutMs?: number;
  /** Timeout for the whole result download, body included. */
  downloadTimeoutMs?: number;
  userAgent?: string;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;

/** Hard ceiling for a result download (1 GiB). */
export const MAX_RESULT_BYTES = 1024 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRetryAfter(header: string | null, message: string): number | undefined {
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    const date = Date.parse(trimmed);
    if (!Number.isNaN(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  const match = /available in (\d+) seconds?/i.exec(message);
  return match?.[1] !== undefined ? Number.parseInt(match[1], 10) : undefined;
}

function fileNameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header);
  if (!match?.[1]) return null;
  // Keep a plain base name only: this value comes from the network.
  const base = match[1].replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return base || null;
}

export class PsykeClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly userAgent: string;

  constructor(options: ClientOptions) {
    if (options.apiKey !== undefined) {
      const problem = describeKeyProblem(options.apiKey);
      if (problem) throw new PsykeApiError({ kind: "config", status: 0, code: "INVALID_API_KEY_FORMAT", message: problem });
    }
    this.apiKey = options.apiKey;
    this.baseUrl = resolveBaseUrl(options.baseUrl);
    const impl = options.fetch ?? (globalThis.fetch as FetchLike | undefined);
    if (!impl) {
      throw new PsykeApiError({ kind: "config", status: 0, code: "NO_FETCH", message: "This Node.js runtime has no fetch. Node.js 18 or newer is required." });
    }
    this.fetchImpl = impl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.userAgent = options.userAgent ?? "psyke-mcp-server";
  }

  private redact(text: string): string {
    return redactSecrets(text, this.apiKey);
  }

  /**
   * Runs one request. `consume` reads the body while the timeout is still
   * armed, so a stalled body is aborted too.
   */
  private async send<T>(
    method: "GET" | "POST",
    path: string,
    init: { body?: FormData | string; headers?: Record<string, string>; timeoutMs: number; accept: string; anonymous?: boolean },
    consume: (response: Response) => Promise<T>,
  ): Promise<T> {
    // Only POST /accounts is anonymous. Every other request must carry a key, and an anonymous one must not.
    if (init.anonymous !== true && this.apiKey === undefined) {
      throw new PsykeApiError({ kind: "config", status: 0, code: "API_KEY_REQUIRED", message: "This request needs an API key." });
    }
    const auth: Record<string, string> = init.anonymous === true || this.apiKey === undefined ? {} : { "X-Reseller-API-Key": this.apiKey };
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, init.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            ...auth,
            Accept: init.accept,
            "User-Agent": this.userAgent,
            ...init.headers,
          },
          body: init.body,
          redirect: "error",
          signal: controller.signal,
        });
      } catch (error) {
        throw this.transportError(error, timedOut, init.timeoutMs);
      }
      if (!response.ok) throw await this.httpError(response);
      try {
        return await consume(response);
      } catch (error) {
        if (error instanceof PsykeApiError) throw error;
        throw this.transportError(error, timedOut, init.timeoutMs);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private transportError(error: unknown, timedOut: boolean, timeoutMs: number): PsykeApiError {
    if (timedOut) {
      return new PsykeApiError({
        kind: "timeout",
        status: 0,
        code: "TIMEOUT",
        message: `The PSYKE API did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    return new PsykeApiError({
      kind: "network",
      status: 0,
      code: "NETWORK_ERROR",
      message: this.redact(`Could not reach the PSYKE API: ${detail}`).slice(0, 500),
    });
  }

  private async httpError(response: Response): Promise<PsykeApiError> {
    let text = "";
    try {
      text = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
    } catch {
      text = "";
    }
    let code = `HTTP_${response.status}`;
    let message = response.statusText || `HTTP ${response.status}`;
    let details: Record<string, unknown> | undefined;
    try {
      const body: unknown = JSON.parse(text);
      if (isRecord(body)) {
        if (typeof body.code === "string" && body.code) code = body.code;
        if (typeof body.message === "string" && body.message) message = body.message;
        else if (typeof body.detail === "string" && body.detail) message = body.detail;
        // Only these documented extras are passed on; nothing else of an error body is.
        const extras: Record<string, unknown> = {};
        for (const field of ["min_topup_usd", "max_topup_usd"] as const) {
          const value = body[field];
          if (typeof value === "string" || typeof value === "number") extras[field] = this.redact(String(value)).slice(0, 32);
        }
        if (Array.isArray(body.supported_pay_currencies)) {
          extras.supported_pay_currencies = stringList(body.supported_pay_currencies).map((c) => this.redact(c).slice(0, 32));
        }
        if (Object.keys(extras).length > 0) details = extras;
      }
    } catch {
      // Not JSON (for example a proxy error page): keep the status line.
    }
    return new PsykeApiError({
      kind: "http",
      status: response.status,
      code: this.redact(code).slice(0, 80),
      message: this.redact(message).slice(0, 500),
      retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after"), message),
      details,
    });
  }

  private async readJson(response: Response): Promise<Record<string, unknown>> {
    const text = await response.text();
    if (text.length > MAX_JSON_BYTES) {
      throw new PsykeApiError({ kind: "invalid_response", status: response.status, code: "INVALID_RESPONSE", message: "The PSYKE API returned an unexpectedly large response." });
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (!isRecord(body)) {
      throw new PsykeApiError({ kind: "invalid_response", status: response.status, code: "INVALID_RESPONSE", message: "The PSYKE API returned a response that is not a JSON object." });
    }
    return body;
  }

  private getJson(path: string): Promise<Record<string, unknown>> {
    return this.send("GET", path, { timeoutMs: this.timeoutMs, accept: "application/json" }, (r) => this.readJson(r));
  }

  private postJson(path: string, payload: Record<string, unknown>, anonymous = false): Promise<Record<string, unknown>> {
    return this.send(
      "POST",
      path,
      { body: JSON.stringify(payload), headers: { "Content-Type": "application/json" }, timeoutMs: this.timeoutMs, accept: "application/json", anonymous },
      (r) => this.readJson(r),
    );
  }

  private invalid(what: string): PsykeApiError {
    return new PsykeApiError({ kind: "invalid_response", status: 200, code: "INVALID_RESPONSE", message: `The PSYKE API returned an unexpected ${what} payload.` });
  }

  /** GET /services */
  async listServices(): Promise<ServiceInfo[]> {
    const body = await this.getJson("/services");
    if (!Array.isArray(body.services)) throw this.invalid("services");
    const services: ServiceInfo[] = [];
    for (const item of body.services as unknown[]) {
      if (!isRecord(item) || typeof item.code !== "string") throw this.invalid("services");
      const price = typeof item.price_per_number === "number" ? item.price_per_number : Number(item.price_per_number);
      if (!Number.isFinite(price) || price < 0) throw this.invalid("services");
      services.push({
        code: item.code,
        name: typeof item.name === "string" ? item.name : item.code,
        platform: typeof item.platform === "string" ? item.platform : "other",
        price_per_number: price,
      });
    }
    return services;
  }

  /** GET /countries */
  async listCountries(): Promise<CountryInfo[]> {
    const body = await this.getJson("/countries");
    if (!Array.isArray(body.countries)) throw this.invalid("countries");
    const countries: CountryInfo[] = [];
    for (const item of body.countries as unknown[]) {
      if (!isRecord(item) || typeof item.code !== "string") throw this.invalid("countries");
      countries.push({
        code: item.code,
        name: typeof item.name === "string" ? item.name : item.code,
        area_code: typeof item.area_code === "string" ? item.area_code : String(item.area_code ?? ""),
      });
    }
    return countries;
  }

  /** GET /balance */
  async getBalance(): Promise<Balance> {
    const body = await this.getJson("/balance");
    if (typeof body.token_balance !== "string" && typeof body.token_balance !== "number") throw this.invalid("balance");
    return {
      token_balance: String(body.token_balance),
      currency: typeof body.currency === "string" ? body.currency : "USD",
    };
  }

  /**
   * POST /accounts (anonymous: sent without the key header, even when this client has a key).
   * Creates an account with a zero balance and returns its API key once. There is no idempotency
   * key: every successful call creates another account. Nothing of a malformed answer is echoed.
   */
  async createAccount(clientName?: string): Promise<AccountCreation> {
    const body = await this.postJson("/accounts", clientName ? { client_name: clientName.slice(0, 64) } : {}, true);
    if (typeof body.api_key !== "string" || describeKeyProblem(body.api_key) !== null) throw this.invalid("account");
    return {
      account_id: String(body.account_id ?? ""),
      api_key: body.api_key,
      key_prefix: typeof body.key_prefix === "string" ? body.key_prefix : "",
      balance: String(body.balance ?? "0.000000"),
      currency: typeof body.currency === "string" ? body.currency : "USD",
      min_topup_usd: nullableString(body.min_topup_usd) ?? "",
      max_topup_usd: nullableString(body.max_topup_usd) ?? "",
      supported_pay_currencies: stringList(body.supported_pay_currencies),
    };
  }

  /** GET /topups/quote. Read-only: an estimate of what a top-up costs in a pay currency. */
  async quoteTopup(args: { payCurrency: string; usdAmount?: string }): Promise<TopupQuote> {
    const query = new URLSearchParams({ pay_currency: args.payCurrency });
    if (args.usdAmount !== undefined) query.set("usd_amount", args.usdAmount);
    const body = await this.getJson(`/topups/quote?${query.toString()}`);
    if (typeof body.pay_currency !== "string") throw this.invalid("top-up quote");
    return {
      pay_currency: body.pay_currency,
      usd_amount: nullableString(body.usd_amount),
      estimated_pay_amount: nullableString(body.estimated_pay_amount),
      min_topup_usd: nullableString(body.min_topup_usd) ?? "",
      max_topup_usd: nullableString(body.max_topup_usd) ?? "",
      amount_allowed: typeof body.amount_allowed === "boolean" ? body.amount_allowed : null,
    };
  }

  /**
   * POST /topups. Creates a payment invoice; no money moves until the user pays it.
   * There is no idempotency key: a repeat creates a second invoice.
   */
  async createTopup(args: { usdAmount: string; payCurrency: string }): Promise<TopupInvoice> {
    const body = await this.postJson("/topups", { usd_amount: args.usdAmount, pay_currency: args.payCurrency });
    const topupId = nullableString(body.topup_id);
    if (topupId === null || typeof body.pay_address !== "string" || body.pay_address === "") throw this.invalid("top-up");
    return {
      topup_id: topupId,
      status: String(body.status ?? ""),
      usd_amount: String(body.usd_amount ?? ""),
      pay_currency: String(body.pay_currency ?? ""),
      pay_amount: nullableString(body.pay_amount),
      pay_address: body.pay_address,
      invoice_url: nullableString(body.invoice_url),
      network: nullableString(body.network),
      expires_at: nullableString(body.expires_at),
    };
  }

  /** GET /topups/{topup_id} */
  async getTopup(topupId: string): Promise<TopupStatus> {
    if (!isValidTopupId(topupId)) {
      throw new PsykeApiError({ kind: "config", status: 0, code: "VALIDATION_ERROR", message: "topup_id must be the id returned by psyke_create_topup." });
    }
    const body = await this.getJson(`/topups/${encodeURIComponent(topupId)}`);
    if (nullableString(body.topup_id) === null || typeof body.status !== "string" || typeof body.credited !== "boolean") throw this.invalid("top-up");
    return {
      topup_id: nullableString(body.topup_id) as string,
      status: body.status,
      usd_amount: String(body.usd_amount ?? ""),
      pay_currency: String(body.pay_currency ?? ""),
      pay_amount: nullableString(body.pay_amount),
      pay_address: typeof body.pay_address === "string" ? body.pay_address : "",
      invoice_url: nullableString(body.invoice_url),
      credited: body.credited,
      credited_usd: String(body.credited_usd ?? ""),
      balance: String(body.balance ?? ""),
      created_at: String(body.created_at ?? ""),
    };
  }

  /** POST /accounts/link-code. Issues a single-use code (inside link_url) that attaches the account to a web login. */
  async createLinkCode(lang?: string): Promise<LinkCode> {
    const body = await this.postJson("/accounts/link-code", lang ? { lang } : {});
    if (typeof body.link_url !== "string" || body.link_url === "") throw this.invalid("link code");
    return {
      link_url: body.link_url,
      expires_at: String(body.expires_at ?? ""),
      expires_in: typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : 900,
    };
  }

  /**
   * POST /orders (multipart/form-data). Charges the wallet immediately.
   * The Idempotency-Key is mandatory here: a caller that retries with the same
   * key gets the original order back (`replayed: true`) instead of a second charge.
   */
  async createOrder(args: {
    serviceCode: string;
    country: string;
    file: Uint8Array | string;
    fileName?: string;
    idempotencyKey: string;
  }): Promise<OrderSubmission> {
    if (!isValidIdempotencyKey(args.idempotencyKey)) {
      throw new PsykeApiError({
        kind: "config",
        status: 0,
        code: "VALIDATION_ERROR",
        message: `Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters.`,
      });
    }
    const form = new FormData();
    form.set("service_code", args.serviceCode);
    form.set("country", args.country);
    form.set("file", new Blob([args.file], { type: "text/plain" }), args.fileName ?? "numbers.txt");
    const body = await this.send(
      "POST",
      "/orders",
      {
        body: form,
        headers: { "Idempotency-Key": args.idempotencyKey },
        timeoutMs: this.uploadTimeoutMs,
        accept: "application/json",
      },
      (r) => this.readJson(r),
    );
    if (typeof body.order_id !== "string" || typeof body.status !== "string") throw this.invalid("order submission");
    return {
      order_id: body.order_id,
      status: body.status,
      service_code: String(body.service_code ?? ""),
      country: String(body.country ?? ""),
      input_count: Number(body.input_count ?? 0),
      cost: String(body.cost ?? ""),
      wallet_balance_after: String(body.wallet_balance_after ?? ""),
      ...(body.replayed === true ? { replayed: true } : {}),
    };
  }

  /** GET /orders/{order_id} */
  async getOrder(orderId: string): Promise<Order> {
    this.assertOrderId(orderId);
    const body = await this.getJson(`/orders/${encodeURIComponent(orderId)}`);
    if (typeof body.order_id !== "string" || typeof body.status !== "string") throw this.invalid("order");
    return {
      order_id: body.order_id,
      status: body.status,
      service_code: String(body.service_code ?? ""),
      country: String(body.country ?? ""),
      input_count: Number(body.input_count ?? 0),
      result_count: Number(body.result_count ?? 0),
      result_suspect: body.result_suspect === true,
      created_at: String(body.created_at ?? ""),
      completed_at: typeof body.completed_at === "string" ? body.completed_at : null,
      failure_message: typeof body.failure_message === "string" ? body.failure_message : "",
    };
  }

  /**
   * GET /orders/{order_id}/result. The body is streamed to `onChunk` and never
   * held in memory as a whole. The download timeout covers the entire stream.
   */
  async downloadResult(orderId: string, onChunk: (chunk: Uint8Array) => void | Promise<void>): Promise<ResultDownload> {
    this.assertOrderId(orderId);
    return this.send(
      "GET",
      `/orders/${encodeURIComponent(orderId)}/result`,
      { timeoutMs: this.downloadTimeoutMs, accept: "text/csv, application/json" },
      async (response) => {
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (!contentType.startsWith("text/")) {
          throw new PsykeApiError({
            kind: "invalid_response",
            status: response.status,
            code: "INVALID_RESPONSE",
            message: "The PSYKE API returned a result that is not a text file.",
          });
        }
        let totalBytes = 0;
        if (response.body) {
          const reader = response.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_RESULT_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new PsykeApiError({
                kind: "invalid_response",
                status: response.status,
                code: "RESULT_TOO_LARGE",
                message: "The result is larger than 1 GiB; download it with the HTTP API directly.",
              });
            }
            try {
              await onChunk(value);
            } catch (error) {
              // The caller's sink failed (for example a full disk). This is a local problem, not a network one.
              await reader.cancel().catch(() => undefined);
              if (error instanceof PsykeApiError) throw error;
              const errno = (error as { code?: unknown }).code;
              throw new PsykeApiError({
                kind: "local_io",
                status: 0,
                code: "OUTPUT_WRITE_FAILED",
                message: `The result could not be written to the local file (${typeof errno === "string" ? errno : "EIO"}). The download was stopped.`,
              });
            }
          }
        }
        return {
          contentType,
          fileName: fileNameFromDisposition(response.headers.get("content-disposition")),
          totalBytes,
        };
      },
    );
  }

  private assertOrderId(orderId: string): void {
    if (!isValidOrderId(orderId)) {
      throw new PsykeApiError({
        kind: "config",
        status: 0,
        code: "VALIDATION_ERROR",
        message: "order_id must be the id returned by psyke_submit_verification (letters, digits, '-' and '_' only).",
      });
    }
  }
}
