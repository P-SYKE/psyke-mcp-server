import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { PsykeApiError, PsykeClient } from "../src/client.js";
import type { FetchLike } from "../src/client.js";
import { CredentialsError, readCredentials, reserveCredentialsFile, resolveCredentialsPath, writeFallbackCredentials } from "../src/credentials.js";
import type { StoredCredentials } from "../src/credentials.js";
import { BASE, SERVICES, TEST_KEY, connect, json, mockFetch } from "./helpers.js";
import type { Route } from "./helpers.js";

const POSIX = process.platform !== "win32";
/** The key the mock API issues. Test-only value; it must never show up in any output. */
const NEW_KEY = "rsl_live_NEWACCT1234567890abcdefghijklmnopqrstuv";
const NEW_PREFIX = NEW_KEY.slice(0, 16);
const FILE_KEY = "rsl_live_FILEKEY0000000000000000000000000000";

const ACCOUNT_OK = {
  account_id: "7c1f0a52-3a52-4c1e-9c69-1d2f6f7a9b10",
  api_key: NEW_KEY,
  key_prefix: NEW_PREFIX,
  balance: "0.000000",
  currency: "USD",
  min_topup_usd: "15.00",
  max_topup_usd: "10000.00",
  supported_pay_currencies: ["usdttrc20", "usdtbsc", "btc"],
};
const QUOTE_OK = { pay_currency: "usdttrc20", usd_amount: "25.00", estimated_pay_amount: "25.31", min_topup_usd: "15.00", max_topup_usd: "10000.00", amount_allowed: true };
const TOPUP_OK = {
  topup_id: "5077125051",
  status: "waiting",
  usd_amount: "25.00",
  pay_currency: "usdttrc20",
  pay_amount: "25.31",
  pay_address: "TXYZexampleAddress000000000000000000",
  invoice_url: "https://pay.example.test/invoice/5077125051",
  network: "trx",
  expires_at: "2026-12-10T13:00:00.000Z",
};
const TOPUP_STATUS = {
  topup_id: "5077125051",
  status: "waiting",
  usd_amount: "25.00",
  pay_currency: "usdttrc20",
  pay_amount: "25.31",
  pay_address: "TXYZexampleAddress000000000000000000",
  invoice_url: "https://pay.example.test/invoice/5077125051",
  credited: false,
  credited_usd: "0.00",
  balance: "0.000000",
  created_at: "2026-12-10T12:00:00+00:00",
};

let root: string;
let dir: string;
let n = 0;
beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "psyke-mcp-instant-")));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  n += 1;
  dir = path.join(root, `case-${n}`);
  await fs.mkdir(dir);
});

/** The credentials file of the current test: inside a directory that does not exist yet. */
const credsPath = (): string => path.join(dir, "home", ".psyke", "credentials.json");

async function writeCreds(file: string, overrides: Partial<StoredCredentials> = {}, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = { api_key: FILE_KEY, account_id: "acct-file", key_prefix: FILE_KEY.slice(0, 16), created_at: "2026-12-10T00:00:00.000Z", base_url: BASE, ...overrides };
  await fs.writeFile(file, JSON.stringify(body), { mode });
  await fs.chmod(file, mode);
}

async function exists(file: string): Promise<boolean> {
  return fs
    .lstat(file)
    .then(() => true)
    .catch(() => false);
}

const modeOf = async (file: string): Promise<number> => (await fs.stat(file)).mode & 0o777;

function accountRoutes(extra: Record<string, Route> = {}): Record<string, Route> {
  return {
    "POST /accounts": () => json(ACCOUNT_OK, 201),
    "GET /balance": () => json({ token_balance: "0.000000", currency: "USD" }),
    ...extra,
  };
}

describe("credentials file", () => {
  it("resolves the path: PSYKE_CREDENTIALS_FILE wins, otherwise ~/.psyke/credentials.json", () => {
    expect(resolveCredentialsPath({}, "/home/someone")).toBe(path.join("/home/someone", ".psyke", "credentials.json"));
    expect(resolveCredentialsPath({ PSYKE_CREDENTIALS_FILE: path.join(dir, "k.json") }, "/home/someone")).toBe(path.join(dir, "k.json"));
    expect(() => resolveCredentialsPath({ PSYKE_CREDENTIALS_FILE: "relative/k.json" }, "/home/someone")).toThrow(CredentialsError);
    expect(() => resolveCredentialsPath({ PSYKE_CREDENTIALS_FILE: "~/k.json" }, "/home/someone")).toThrow(/absolute path/);
  });

  it("writes a 0600 file in a 0700 directory through a temp file, and reads it back", async () => {
    const file = credsPath();
    const reservation = await reserveCredentialsFile(file);
    // Before the commit only the temp file exists.
    expect(await exists(file)).toBe(false);
    expect((await fs.readdir(path.dirname(file))).filter((f) => f.endsWith(".tmp"))).toHaveLength(1);
    const credentials: StoredCredentials = { api_key: NEW_KEY, account_id: "a1", key_prefix: NEW_PREFIX, created_at: "2026-12-10T00:00:00.000Z", base_url: BASE };
    await reservation.commit(credentials);
    expect(await fs.readdir(path.dirname(file))).toEqual(["credentials.json"]);
    if (POSIX) {
      expect(await modeOf(file)).toBe(0o600);
      expect(await modeOf(path.dirname(file))).toBe(0o700);
    }
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(credentials);
    expect(await readCredentials(file)).toEqual(credentials);
  });

  it("returns null when there is no file and leaves nothing behind after abort", async () => {
    const file = credsPath();
    expect(await readCredentials(file)).toBeNull();
    const reservation = await reserveCredentialsFile(file);
    await reservation.abort();
    expect(await fs.readdir(path.dirname(file))).toEqual([]);
  });

  it("never replaces an existing credentials file", async () => {
    const file = credsPath();
    await writeCreds(file);
    const before = await fs.readFile(file, "utf8");
    const reservation = await reserveCredentialsFile(file);
    await expect(reservation.commit({ api_key: NEW_KEY, account_id: "a2", key_prefix: NEW_PREFIX, created_at: "x", base_url: BASE })).rejects.toMatchObject({ code: "CREDENTIALS_FILE_EXISTS" });
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(await fs.readdir(path.dirname(file))).toEqual(["credentials.json"]);
  });

  it.skipIf(!POSIX)("refuses a symlink and a group or world readable file, without putting the key in the error", async () => {
    const real = path.join(dir, "real.json");
    await writeCreds(real);
    const link = path.join(dir, "link.json");
    await fs.symlink(real, link);
    const linked = await readCredentials(link).catch((e: unknown) => e as CredentialsError);
    expect(linked).toBeInstanceOf(CredentialsError);
    expect((linked as CredentialsError).code).toBe("CREDENTIALS_FILE_UNSAFE");

    for (const mode of [0o644, 0o640, 0o604]) {
      const loose = path.join(dir, `loose-${mode}.json`);
      await writeCreds(loose, {}, mode);
      const error = (await readCredentials(loose).catch((e: unknown) => e)) as CredentialsError;
      expect(error.code).toBe("CREDENTIALS_FILE_PERMISSIONS");
      expect(error.message).toContain(`chmod 600 "${loose}"`);
      expect(error.message).not.toContain(FILE_KEY);
    }
  });

  it("refuses a file that is not a credentials file, without echoing its content", async () => {
    const file = path.join(dir, "bad.json");
    await fs.writeFile(file, `{"api_key": "not-a-key", "note": "${FILE_KEY}"}`, { mode: 0o600 });
    const error = (await readCredentials(file).catch((e: unknown) => e)) as CredentialsError;
    expect(error.code).toBe("CREDENTIALS_FILE_INVALID");
    expect(error.message).not.toContain(FILE_KEY);
    await fs.writeFile(file, "not json", { mode: 0o600 });
    expect(((await readCredentials(file).catch((e: unknown) => e)) as CredentialsError).code).toBe("CREDENTIALS_FILE_INVALID");
    // A directory where the file should be.
    expect(((await readCredentials(dir).catch((e: unknown) => e)) as CredentialsError).code).toBe("CREDENTIALS_FILE_UNSAFE");
  });

  it("writes the fallback file with mode 0600 and fails cleanly when it cannot", async () => {
    const credentials: StoredCredentials = { api_key: NEW_KEY, account_id: "a1", key_prefix: NEW_PREFIX, created_at: "x", base_url: BASE };
    const target = await writeFallbackCredentials(credentials, dir);
    expect(path.dirname(target)).toBe(dir);
    if (POSIX) expect(await modeOf(target)).toBe(0o600);
    expect(await readCredentials(target)).toEqual(credentials);
    const error = (await writeFallbackCredentials(credentials, path.join(dir, "missing")).catch((e: unknown) => e)) as CredentialsError;
    expect(error.code).toBe("CREDENTIALS_WRITE_FAILED");
    expect(error.message).not.toContain(NEW_KEY);
  });
});

describe("client: instant start endpoints", () => {
  it("creates an account anonymously: no key header, even on a client that has a key", async () => {
    const m = mockFetch({ "POST /accounts": () => json(ACCOUNT_OK, 201) });
    for (const client of [new PsykeClient({ fetch: m.fetch }), new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch })]) {
      const account = await client.createAccount("psyke-mcp-server/9.9.9");
      expect(account.api_key).toBe(NEW_KEY);
      expect(account.supported_pay_currencies).toEqual(["usdttrc20", "usdtbsc", "btc"]);
    }
    expect(m.calls).toHaveLength(2);
    for (const call of m.calls) {
      expect(call.url).toBe(`${BASE}/accounts`);
      expect(call.headers["x-reseller-api-key"]).toBeUndefined();
      expect(call.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(String(call.body))).toEqual({ client_name: "psyke-mcp-server/9.9.9" });
      expect(call.redirect).toBe("error");
    }
  });

  it("an anonymous client cannot call an endpoint that needs a key", async () => {
    const m = mockFetch({ "GET /balance": () => json({ token_balance: "1", currency: "USD" }) });
    const error = (await new PsykeClient({ fetch: m.fetch }).getBalance().catch((e: unknown) => e)) as PsykeApiError;
    expect(error.code).toBe("API_KEY_REQUIRED");
    expect(m.calls).toHaveLength(0);
  });

  it("echoes nothing of an account answer whose api_key is malformed", async () => {
    const m = mockFetch({ "POST /accounts": () => json({ ...ACCOUNT_OK, api_key: "oops-secret-value", key_prefix: "oops-secret" }, 201) });
    const error = (await new PsykeClient({ fetch: m.fetch }).createAccount().catch((e: unknown) => e)) as PsykeApiError;
    expect(error.code).toBe("INVALID_RESPONSE");
    expect(error.message).not.toContain("oops");
  });

  it("sends top-up requests with the key and passes the documented error extras on", async () => {
    const m = mockFetch({
      "GET /topups/quote": () => json(QUOTE_OK),
      "POST /topups": () => json({ code: "UNSUPPORTED_CURRENCY", message: "Unsupported pay_currency.", supported_pay_currencies: ["usdttrc20"], secret: "x" }, 400),
      "GET /topups/5077125051": () => json(TOPUP_STATUS),
      "POST /accounts/link-code": () => json({ code: "ABCD2345", link_url: "https://p-syke.com/ko/link-account?code=ABCD2345", expires_at: "2026-12-10T12:15:00+00:00", expires_in: 900 }, 201),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    expect(await client.quoteTopup({ payCurrency: "usdttrc20", usdAmount: "25.00" })).toEqual(QUOTE_OK);
    expect(m.calls[0]?.url).toBe(`${BASE}/topups/quote?pay_currency=usdttrc20&usd_amount=25.00`);
    const error = (await client.createTopup({ usdAmount: "25.00", payCurrency: "doge" }).catch((e: unknown) => e)) as PsykeApiError;
    expect(error.details).toEqual({ supported_pay_currencies: ["usdttrc20"] });
    expect(JSON.parse(String(m.calls[1]?.body))).toEqual({ usd_amount: "25.00", pay_currency: "doge" });
    expect((await client.getTopup("5077125051")).credited).toBe(false);
    expect((await client.createLinkCode("ko")).link_url).toContain("/ko/link-account?code=");
    expect(JSON.parse(String(m.calls[3]?.body))).toEqual({ lang: "ko" });
    for (const call of m.calls) expect(call.headers["x-reseller-api-key"]).toBe(TEST_KEY);
    const bad = (await client.getTopup("../orders").catch((e: unknown) => e)) as PsykeApiError;
    expect(bad.code).toBe("VALIDATION_ERROR");
    expect(m.calls).toHaveLength(4);
  });
});

describe("client: throttled account creation", () => {
  it("reports Retry-After of a throttled POST /accounts and does not retry", async () => {
    const m = mockFetch({ "POST /accounts": () => json({ message: "Request was throttled.", code: "throttled", is_error: true }, 429, { "retry-after": "42" }) });
    const error = await new PsykeClient({ fetch: m.fetch }).createAccount("psyke-mcp-server").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PsykeApiError);
    expect(error).toMatchObject({ kind: "http", status: 429, code: "throttled", retryAfterSeconds: 42 });
    expect(m.calls).toHaveLength(1);
  });
});

describe("psyke_create_account", () => {
  // Everything the process writes while a test runs. The key must not be in any of it.
  let written: string[];
  beforeEach(() => {
    written = [];
    const capture = (chunk: unknown): boolean => {
      written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(capture as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(capture as typeof process.stderr.write);
    for (const method of ["log", "info", "debug", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(" "));
      });
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("explains and makes zero requests without confirm_create: true", async () => {
    const m = mockFetch(accountRoutes());
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    for (const args of [{}, { confirm_create: false }]) {
      const r = await call("psyke_create_account", args);
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ dry_run: true, account_created: false, requests_made: 0, already_configured: false, credentials_file: file, api_base_url: BASE, minimum_topup_usd: "15.00" });
      expect(r.data.what_will_happen.join(" ")).toContain(file);
      expect(r.data.what_will_happen.join(" ")).toMatch(/moves no money/);
      expect(r.data.recovery_warning).toMatch(/cannot be reached any more, unless the account was linked to a web account/);
      expect(r.data.next_step).toMatch(/confirm_create: true/);
    }
    // Only the boolean true confirms.
    for (const value of ["true", 1, "yes"]) {
      const r = await call("psyke_create_account", { confirm_create: value });
      expect(r.data?.account_created ?? false).toBe(false);
    }
    expect(m.calls).toHaveLength(0);
    expect(await exists(path.join(dir, "home"))).toBe(false);
  });

  it("creates the account, saves the key with mode 0600 and never shows it", async () => {
    const m = mockFetch(accountRoutes());
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      dry_run: false,
      account_created: true,
      key_saved: true,
      account_id: ACCOUNT_OK.account_id,
      key_prefix: NEW_PREFIX,
      credentials_file: file,
      balance: "0.000000",
      min_topup_usd: "15.00",
      max_topup_usd: "10000.00",
      supported_pay_currencies: ["usdttrc20", "usdtbsc", "btc"],
    });
    expect(r.data.next_step).toMatch(/psyke_create_topup/);
    expect(r.data.recovery_warning).toMatch(/psyke_link_web_account/);
    expect(Object.keys(r.data)).not.toContain("api_key");

    // One anonymous request.
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]?.url).toBe(`${BASE}/accounts`);
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBeUndefined();

    // The file was written before the result came back.
    const saved = JSON.parse(await fs.readFile(file, "utf8"));
    expect(saved).toMatchObject({ api_key: NEW_KEY, account_id: ACCOUNT_OK.account_id, key_prefix: NEW_PREFIX, base_url: BASE });
    expect(Number.isNaN(Date.parse(saved.created_at))).toBe(false);
    expect(Object.keys(saved).sort()).toEqual(["account_id", "api_key", "base_url", "created_at", "key_prefix"]);
    if (POSIX) {
      expect(await modeOf(file)).toBe(0o600);
      expect(await modeOf(path.dirname(file))).toBe(0o700);
    }
    expect(await fs.readdir(path.dirname(file))).toEqual(["credentials.json"]);

    // The key is in the file and nowhere else: not in the result, not on stdout, not on stderr.
    expect(r.text).not.toContain(NEW_KEY);
    expect(r.text).not.toContain(NEW_KEY.slice(0, 20));
    expect(written.join("\n")).not.toContain(NEW_KEY);

    // The saved key works at once, with no restart.
    const balance = await call("psyke_get_balance");
    expect(balance.data).toEqual({ token_balance: "0.000000", currency: "USD" });
    expect(m.calls[1]?.headers["x-reseller-api-key"]).toBe(NEW_KEY);
    expect(balance.text).not.toContain(NEW_KEY);
  });

  it("refuses a second create with ACCOUNT_ALREADY_CONFIGURED and makes no request", async () => {
    const m = mockFetch(accountRoutes());
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    await call("psyke_create_account", { confirm_create: true });
    const before = await fs.readFile(file, "utf8");
    const again = await call("psyke_create_account", { confirm_create: true });
    expect(again.isError).toBe(true);
    expect(again.data.error.code).toBe("ACCOUNT_ALREADY_CONFIGURED");
    expect(again.data).toMatchObject({ account_created: false, requests_made: 0, configured: { key_source: "credentials file", credentials_file: file, account_id: ACCOUNT_OK.account_id, key_prefix: NEW_PREFIX } });
    expect(again.text).not.toContain(NEW_KEY);
    expect(m.count("POST /accounts")).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(before);

    // A new server process on the same machine refuses too, and the dry run says why.
    const fresh = await connect({ fetch: m.fetch, credentialsFile: file });
    expect((await fresh.call("psyke_create_account", { confirm_create: true })).data.error.code).toBe("ACCOUNT_ALREADY_CONFIGURED");
    expect((await fresh.call("psyke_create_account")).data).toMatchObject({ dry_run: true, already_configured: true });
    expect(m.count("POST /accounts")).toBe(1);
  });

  it("refuses when PSYKE_API_KEY is set, without touching the file system", async () => {
    const m = mockFetch(accountRoutes());
    const file = credsPath();
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, credentialsFile: file });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.data.error.code).toBe("ACCOUNT_ALREADY_CONFIGURED");
    expect(r.data.configured.key_source).toMatch(/PSYKE_API_KEY/);
    expect(r.text).not.toContain(TEST_KEY);
    expect(m.calls).toHaveLength(0);
    expect(await exists(path.join(dir, "home"))).toBe(false);
  });

  it("never replaces a credentials file it cannot use", async () => {
    const m = mockFetch(accountRoutes());
    const file = credsPath();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "garbage that may once have been a key file", { mode: 0o600 });
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("CREDENTIALS_FILE_INVALID");
    expect(r.data).toMatchObject({ account_created: false, requests_made: 0 });
    expect((await call("psyke_create_account")).data).toMatchObject({ dry_run: true, can_create: false, blocked_by: { code: "CREDENTIALS_FILE_INVALID" } });
    expect(m.calls).toHaveLength(0);
    expect(await fs.readFile(file, "utf8")).toBe("garbage that may once have been a key file");
  });

  it("checks that the key can be stored before asking the server for one", async () => {
    const m = mockFetch(accountRoutes());
    // The parent of the credentials directory is a file, so the directory cannot be created.
    await fs.writeFile(path.join(dir, "home"), "in the way");
    const { call } = await connect({ fetch: m.fetch, credentialsFile: credsPath() });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("CREDENTIALS_NOT_WRITABLE");
    expect(r.data).toMatchObject({ account_created: false, requests_made: 0 });
    expect(m.calls).toHaveLength(0);
  });

  it("reports a lost answer as 'an account may or may not exist' and a retry as harmless", async () => {
    const failing: FetchLike = async () => {
      throw new Error(`socket hang up while sending ${NEW_KEY}`);
    };
    const file = credsPath();
    const { call } = await connect({ fetch: failing, credentialsFile: file });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("NETWORK_ERROR");
    expect(r.data).toMatchObject({ account_created: "unknown", key_saved: false, money_moved: false });
    expect(r.data.next_step).toMatch(/may or may not exist/);
    expect(r.data.next_step).toMatch(/harmless/);
    expect(r.data.next_step).toMatch(/new, empty account/);
    expect(r.data.next_step).toMatch(/no money was involved/);
    expect(r.text).not.toContain(NEW_KEY);
    // Nothing is left behind, so a retry starts clean.
    expect(await exists(file)).toBe(false);
    expect(await fs.readdir(path.dirname(file))).toEqual([]);

    // A timeout and an answer that is not from the API are just as unknown.
    const hanging: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const timedOut = await (await connect({ fetch: hanging, credentialsFile: file })).call("psyke_create_account", { confirm_create: true });
    expect(timedOut.data.error.code).toBe("TIMEOUT");
    expect(timedOut.data.account_created).toBe("unknown");
    const proxy = mockFetch({ "POST /accounts": () => new Response("<html>Bad Gateway</html>", { status: 502 }) });
    const viaProxy = await (await connect({ fetch: proxy.fetch, credentialsFile: file })).call("psyke_create_account", { confirm_create: true });
    expect(viaProxy.data.account_created).toBe("unknown");
    // No attempt retried by itself.
    expect(proxy.calls).toHaveLength(1);
  });

  it("treats a 201 with an unusable key as unknown and echoes nothing of it", async () => {
    const m = mockFetch({ "POST /accounts": () => json({ ...ACCOUNT_OK, api_key: "garbled-secret-value" }, 201) });
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.data.error.code).toBe("INVALID_RESPONSE");
    expect(r.data.account_created).toBe("unknown");
    expect(r.text).not.toContain("garbled");
    expect(await exists(file)).toBe(false);
  });

  it("maps the documented refusals to clear messages that point to the website", async () => {
    const cases: Array<[Route, string, number, RegExp]> = [
      [() => json({ code: "NOT_FOUND", message: "Not found." }, 404), "NOT_FOUND", 404, /not available on this API right now/],
      [() => new Response("Not Found", { status: 404 }), "HTTP_404", 404, /not available on this API right now/],
      [() => json({ code: "IP_ACCOUNT_LIMIT", message: "Too many accounts from this address." }, 429), "IP_ACCOUNT_LIMIT", 429, /Too many accounts were created from this network address/],
      [() => json({ code: "DAILY_ACCOUNT_CAP", message: "Daily limit reached." }, 429), "DAILY_ACCOUNT_CAP", 429, /daily limit/i],
      [() => json({ code: "ACCOUNT_UNAVAILABLE", message: "The account could not be created. Please retry." }, 503), "ACCOUNT_UNAVAILABLE", 503, /Try again in a minute/],
    ];
    for (const [route, code, status, hint] of cases) {
      const m = mockFetch({ "POST /accounts": route });
      const file = credsPath();
      const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
      const r = await call("psyke_create_account", { confirm_create: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code, http_status: status });
      expect(r.data.error.hint).toMatch(hint);
      expect(r.data.error.hint).toContain("https://p-syke.com/numbercheck/");
      expect(r.data).toMatchObject({ account_created: false, key_saved: false });
      expect(m.calls).toHaveLength(1);
      expect(await exists(file)).toBe(false);
    }
    const limit = mockFetch({ "POST /accounts": () => json({ code: "IP_ACCOUNT_LIMIT", message: "Too many accounts from this address." }, 429) });
    const limited = await (await connect({ fetch: limit.fetch, credentialsFile: credsPath() })).call("psyke_create_account", { confirm_create: true });
    expect(limited.data.error.hint).toMatch(/last 24 hours/);
    expect(limited.data.error.hint).toMatch(/do not keep retrying/);
    const validation = mockFetch({ "POST /accounts": () => json({ code: "VALIDATION_ERROR", message: "client_name must be a string." }, 400) });
    const r = await (await connect({ fetch: validation.fetch, credentialsFile: credsPath() })).call("psyke_create_account", { confirm_create: true });
    expect(r.data.error.code).toBe("VALIDATION_ERROR");
    expect(r.data.account_created).toBe(false);
  });

  it("surfaces a throttled POST /accounts with retry_after_seconds, creates nothing and does not retry", async () => {
    const withHeader = mockFetch({
      "POST /accounts": () => json({ message: "Request was throttled. Expected available in 23 seconds.", code: "throttled", is_error: true }, 429, { "retry-after": "23" }),
    });
    const file = credsPath();
    const r = await (await connect({ fetch: withHeader.fetch, credentialsFile: file })).call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: 23 });
    expect(r.data.error.hint).toMatch(/Wait at least 23 seconds/);
    expect(r.data.error.hint).toMatch(/do not retry in a loop/);
    expect(r.data.error.hint).toContain("https://p-syke.com/numbercheck/");
    expect(r.data).toMatchObject({ account_created: false, key_saved: false });
    expect(withHeader.calls).toHaveLength(1);
    expect(await exists(file)).toBe(false);

    // No Retry-After header and no number in the message: still a clear wait, never a loop.
    const bare = mockFetch({ "POST /accounts": () => json({ message: "Request was throttled.", code: "throttled", is_error: true }, 429) });
    const b = await (await connect({ fetch: bare.fetch, credentialsFile: credsPath() })).call("psyke_create_account", { confirm_create: true });
    expect(b.data.error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: null });
    expect(b.data.error.hint).toMatch(/Wait at least a minute/);
    expect(b.data.account_created).toBe(false);
    expect(bare.calls).toHaveLength(1);
  });

  it("says so loudly and saves to a 0600 fallback file when the credentials file cannot be written after the account exists", async () => {
    const file = credsPath();
    const credsDir = path.dirname(file);
    const tmpDir = path.join(dir, "ostmp");
    await fs.mkdir(tmpDir);
    const m = mockFetch(
      accountRoutes({
        // The directory disappears between the pre-flight check and the write.
        "POST /accounts": async () => {
          await fs.rm(credsDir, { recursive: true, force: true });
          await fs.writeFile(credsDir, "now a file");
          return json(ACCOUNT_OK, 201);
        },
      }),
    );
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file, tmpDir });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(false);
    expect(r.data.warning).toMatch(/^ACTION NEEDED\. THE ACCOUNT WAS CREATED BUT ITS KEY COULD NOT BE SAVED TO /);
    expect(r.data).toMatchObject({ account_created: true, key_saved: "fallback_file_only", account_id: ACCOUNT_OK.account_id, key_prefix: NEW_PREFIX, credentials_file: file });
    expect(r.data.credentials_file_error.code).toBe("CREDENTIALS_WRITE_FAILED");
    const fallback: string = r.data.fallback_file;
    expect(path.dirname(fallback)).toBe(tmpDir);
    expect(r.data.next_step).toContain(`mv "${fallback}" "${file}"`);
    expect(r.data.next_step).toContain("PSYKE_CREDENTIALS_FILE");
    // The key went to the fallback file, never into the answer.
    expect(JSON.parse(await fs.readFile(fallback, "utf8"))).toMatchObject({ api_key: NEW_KEY, base_url: BASE });
    if (POSIX) expect(await modeOf(fallback)).toBe(0o600);
    expect(r.text).not.toContain(NEW_KEY);
    expect(written.join("\n")).not.toContain(NEW_KEY);

    // The key works for the rest of the session.
    expect((await call("psyke_get_balance")).isError).toBe(false);
    expect(m.calls.at(-1)?.headers["x-reseller-api-key"]).toBe(NEW_KEY);

    // Still broken: a repeat neither creates a second account nor loses the first.
    const stillBroken = await call("psyke_create_account", { confirm_create: true });
    expect(stillBroken.isError).toBe(true);
    expect(stillBroken.data).toMatchObject({ account_created: false, key_saved: false, requests_made: 0 });
    expect(await exists(fallback)).toBe(true);

    // Fixed: the same key is saved to the credentials file, with no new account, and the fallback is removed.
    await fs.rm(credsDir);
    expect((await call("psyke_create_account")).data.next_step).toMatch(/No new account is created/);
    const saved = await call("psyke_create_account", { confirm_create: true });
    expect(saved.data).toMatchObject({ account_created: false, key_saved: true, requests_made: 0, credentials_file: file });
    expect(JSON.parse(await fs.readFile(file, "utf8")).api_key).toBe(NEW_KEY);
    expect(await exists(fallback)).toBe(false);
    expect(m.count("POST /accounts")).toBe(1);
    expect(saved.text + stillBroken.text).not.toContain(NEW_KEY);
  });

  it("creates one account when a client sends two confirmed calls at once", async () => {
    const m = mockFetch(
      accountRoutes({
        "POST /accounts": async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return json(ACCOUNT_OK, 201);
        },
      }),
    );
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const [first, second] = await Promise.all([call("psyke_create_account", { confirm_create: true }), call("psyke_create_account", { confirm_create: true })]);
    expect(m.count("POST /accounts")).toBe(1);
    expect([first.data.account_created, second.data.account_created].sort()).toEqual([false, true]);
    expect([first, second].find((r) => r.isError)?.data.error.code).toBe("ACCOUNT_ALREADY_CONFIGURED");
    expect(JSON.parse(await fs.readFile(file, "utf8")).api_key).toBe(NEW_KEY);
  });

  it("keeps the other process's credentials file when two servers create an account at the same moment", async () => {
    const file = credsPath();
    const tmpDir = path.join(dir, "ostmp");
    await fs.mkdir(tmpDir);
    const m = mockFetch(
      accountRoutes({
        // Another server process finishes its own account while this request is in flight.
        "POST /accounts": async () => {
          await writeCreds(file);
          return json(ACCOUNT_OK, 201);
        },
      }),
    );
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file, tmpDir });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.data.warning).toMatch(/^ACTION NEEDED\. A SECOND ACCOUNT WAS CREATED/);
    expect(r.data).toMatchObject({ account_created: true, key_saved: "extra_account_in_fallback_file", extra_account: { account_id: ACCOUNT_OK.account_id, key_prefix: NEW_PREFIX } });
    expect(r.data.next_step).toMatch(/Do not move fallback_file over credentials_file/);
    // The file of the other process is untouched and is the one in use; the extra key is in the fallback file only.
    expect(JSON.parse(await fs.readFile(file, "utf8")).api_key).toBe(FILE_KEY);
    expect(JSON.parse(await fs.readFile(r.data.fallback_file, "utf8")).api_key).toBe(NEW_KEY);
    await call("psyke_get_balance");
    expect(m.calls.at(-1)?.headers["x-reseller-api-key"]).toBe(FILE_KEY);
    expect(r.text).not.toContain(NEW_KEY);
    expect(r.text).not.toContain(FILE_KEY);
    expect(written.join("\n")).not.toContain(NEW_KEY);
  });

  it("does not print the key even when it cannot be saved anywhere", async () => {
    const file = credsPath();
    const credsDir = path.dirname(file);
    const m = mockFetch(
      accountRoutes({
        "POST /accounts": async () => {
          await fs.rm(credsDir, { recursive: true, force: true });
          await fs.writeFile(credsDir, "now a file");
          return json(ACCOUNT_OK, 201);
        },
      }),
    );
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file, tmpDir: path.join(dir, "no-such-tmp") });
    const r = await call("psyke_create_account", { confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("CREDENTIALS_WRITE_FAILED");
    expect(r.data.error.message).toMatch(/THE ACCOUNT WAS CREATED BUT ITS KEY COULD NOT BE SAVED ANYWHERE/);
    expect(r.data).toMatchObject({ account_created: true, key_saved: false, account_id: ACCOUNT_OK.account_id });
    expect(r.data.next_step).toMatch(/psyke_link_web_account/);
    expect(r.text).not.toContain(NEW_KEY);
    expect(written.join("\n")).not.toContain(NEW_KEY);
    // The key is still usable in this session, so the account can be saved or linked.
    expect((await call("psyke_get_balance")).isError).toBe(false);
    expect(m.calls.at(-1)?.headers["x-reseller-api-key"]).toBe(NEW_KEY);
  });
});

describe("key resolution", () => {
  it("uses the key from the credentials file", async () => {
    const m = mockFetch({ "GET /balance": () => json({ token_balance: `7.500000 ${FILE_KEY}`, currency: "USD" }) });
    const file = credsPath();
    await writeCreds(file);
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const r = await call("psyke_get_balance");
    expect(r.isError).toBe(false);
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBe(FILE_KEY);
    // A key from the file is redacted like one from the environment, even when the server echoes it.
    expect(r.text).not.toContain(FILE_KEY);
    expect(r.text).toContain("[REDACTED]");
  });

  it("PSYKE_API_KEY wins over the file, and a broken file does not get in its way", async () => {
    const m = mockFetch({ "GET /balance": () => json({ token_balance: "1.000000", currency: "USD" }) });
    const file = credsPath();
    await writeCreds(file);
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, credentialsFile: file });
    expect((await call("psyke_get_balance")).isError).toBe(false);
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBe(TEST_KEY);

    await fs.writeFile(file, "broken", { mode: 0o600 });
    await fs.chmod(file, 0o644);
    expect((await call("psyke_get_balance")).isError).toBe(false);
    expect(m.calls[1]?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
  });

  it("never sends a saved key to a different base URL", async () => {
    const m = mockFetch({});
    const file = credsPath();
    await writeCreds(file);
    const other = "https://staging.example.test/api/reseller";
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file, baseUrl: other });
    for (const [name, args] of [
      ["psyke_get_balance", {}],
      ["psyke_list_services", {}],
      ["psyke_topup_quote", { pay_currency: "usdttrc20" }],
      ["psyke_create_topup", { usd_amount: 20, pay_currency: "usdttrc20", confirm_create: true }],
      ["psyke_link_web_account", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.data.error.code).toBe("CREDENTIALS_BASE_URL_MISMATCH");
      expect(r.data.error.message).toContain(BASE);
      expect(r.data.error.message).toContain(other);
      expect(r.data.request_sent).toBe(false);
      expect(r.text).not.toContain(FILE_KEY);
    }
    // The existing file is not replaced by an account on the other API either.
    const create = await call("psyke_create_account", { confirm_create: true });
    expect(create.data.error.code).toBe("ACCOUNT_ALREADY_CONFIGURED");
    // It does not claim that the saved key works here.
    expect(create.data.error.message).not.toMatch(/other tools work/);
    expect(create.data.error.message).toContain(other);
    expect(create.data.configured).toMatchObject({ usable_with_current_base_url: false, api_base_url: BASE, current_api_base_url: other });
    expect(create.data.next_step).toMatch(/PSYKE_CREDENTIALS_FILE/);
    const dry = await call("psyke_create_account");
    expect(dry.data.next_step).toMatch(/CREDENTIALS_BASE_URL_MISMATCH/);
    expect(dry.data.next_step).not.toMatch(/the other tools work now/);
    expect(m.calls).toHaveLength(0);

    // The same file works again for the URL it was issued by, written with or without a trailing slash.
    const home = mockFetch({ "GET /balance": () => json({ token_balance: "1.000000", currency: "USD" }) });
    const back = await connect({ fetch: home.fetch, credentialsFile: file, baseUrl: `${BASE}/` });
    expect((await back.call("psyke_get_balance")).isError).toBe(false);
    expect(home.calls[0]?.headers["x-reseller-api-key"]).toBe(FILE_KEY);
  });

  it.skipIf(!POSIX)("refuses a symlinked or loosely permitted credentials file and sends nothing", async () => {
    const m = mockFetch({ "GET /balance": () => json({ token_balance: "1.000000", currency: "USD" }), "GET /services": () => json(SERVICES) });
    const real = path.join(dir, "real.json");
    await writeCreds(real);
    const link = path.join(dir, "link.json");
    await fs.symlink(real, link);
    const viaLink = await connect({ fetch: m.fetch, credentialsFile: link });
    const a = await viaLink.call("psyke_get_balance");
    expect(a.isError).toBe(true);
    expect(a.data.error.code).toBe("CREDENTIALS_FILE_UNSAFE");
    expect(a.data.error.message).toMatch(/symbolic link/);

    const loose = path.join(dir, "loose.json");
    await writeCreds(loose, {}, 0o644);
    const viaLoose = await connect({ fetch: m.fetch, credentialsFile: loose });
    const b = await viaLoose.call("psyke_get_balance");
    expect(b.isError).toBe(true);
    expect(b.data.error.code).toBe("CREDENTIALS_FILE_PERMISSIONS");
    expect(b.data.error.message).toContain(`chmod 600 "${loose}"`);
    // Creating an account does not paper over it, and the keyless tools still work.
    expect((await viaLoose.call("psyke_create_account", { confirm_create: true })).data.error.code).toBe("CREDENTIALS_FILE_PERMISSIONS");
    const estimate = await viaLoose.call("psyke_estimate_cost", { service_code: "tg-active", count: 10000 });
    expect(estimate.isError).toBe(false);
    expect(estimate.data.price_source).toBe("indicative");
    expect(estimate.data.live_price_error.code).toBe("CREDENTIALS_FILE_PERMISSIONS");
    expect((await viaLoose.call("psyke_format_e164", { numbers: ["+14155552671"] })).isError).toBe(false);
    expect(m.calls).toHaveLength(0);
    expect(a.text + b.text).not.toContain(FILE_KEY);

    // After chmod 600 the same file is accepted.
    await fs.chmod(loose, 0o600);
    expect((await viaLoose.call("psyke_get_balance")).isError).toBe(false);
    expect(m.calls).toHaveLength(1);
  });

  it("names the credentials file when the API rejects the saved key", async () => {
    const m = mockFetch({ "GET /balance": () => json({ message: "invalid api key", code: "authentication_failed", is_error: true }, 401) });
    const file = credsPath();
    await writeCreds(file);
    const r = await (await connect({ fetch: m.fetch, credentialsFile: file })).call("psyke_get_balance");
    expect(r.data.error).toMatchObject({ code: "authentication_failed", http_status: 401 });
    expect(r.data.error.hint).toContain(file);
    expect(r.text).not.toContain(FILE_KEY);
    // How to recover: a replacement key from the website goes into PSYKE_API_KEY, which wins over the file.
    expect(r.data.error.hint).toMatch(/linked to a web account/);
    expect(r.data.error.hint).toMatch(/create a replacement key there and set it as PSYKE_API_KEY/);
    expect(r.data.error.hint).toMatch(/takes precedence over the file/);
    expect(r.data.error.hint).toMatch(/move the credentials file away/);
    expect(r.data.error.hint).toContain("https://p-syke.com/");
    expect(m.calls).toHaveLength(1);
  });

  it("keeps the PSYKE_API_KEY hint when the rejected key came from the environment", async () => {
    const m = mockFetch({ "GET /balance": () => json({ message: "invalid api key", code: "authentication_failed", is_error: true }, 401) });
    const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_get_balance");
    expect(r.data.error.hint).toMatch(/Check PSYKE_API_KEY/);
    expect(r.data.error.hint).not.toMatch(/credentials file/);
    expect(r.text).not.toContain(TEST_KEY);
  });
});

describe("top-ups", () => {
  const routes = (extra: Record<string, Route> = {}): Record<string, Route> => ({
    "GET /topups/quote": () => json(QUOTE_OK),
    "POST /topups": () => json(TOPUP_OK, 201),
    "GET /topups/5077125051": () => json(TOPUP_STATUS),
    ...extra,
  });

  it("psyke_topup_quote reads a quote, with or without an amount", async () => {
    const m = mockFetch(routes({ "GET /topups/quote": (c) => json(c.url.includes("usd_amount") ? QUOTE_OK : { ...QUOTE_OK, usd_amount: null, estimated_pay_amount: null, amount_allowed: null }) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const withAmount = await call("psyke_topup_quote", { pay_currency: " USDTTRC20 ", usd_amount: 25 });
    expect(withAmount.isError).toBe(false);
    expect(withAmount.data).toMatchObject({ ...QUOTE_OK, invoice_created: false });
    expect(withAmount.data.next_step).toMatch(/psyke_create_topup/);
    expect(m.calls[0]?.url).toBe(`${BASE}/topups/quote?pay_currency=usdttrc20&usd_amount=25.00`);
    expect(m.calls[0]?.method).toBe("GET");
    const limitsOnly = await call("psyke_topup_quote", { pay_currency: "usdttrc20" });
    expect(limitsOnly.data).toMatchObject({ usd_amount: null, amount_allowed: null, min_topup_usd: "15.00", max_topup_usd: "10000.00" });
    expect(m.calls[1]?.url).toBe(`${BASE}/topups/quote?pay_currency=usdttrc20`);
  });

  it("psyke_create_topup without confirm_create is a dry run through the quote endpoint", async () => {
    const m = mockFetch(routes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    for (const args of [{}, { confirm_create: false }]) {
      const r = await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", ...args });
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ dry_run: true, invoice_created: false, money_moved: false, quote: QUOTE_OK });
      expect(r.data.next_step).toMatch(/confirm_create: true/);
    }
    expect(m.count("GET /topups/quote?pay_currency=usdttrc20&usd_amount=25.00")).toBe(2);
    expect(m.count("POST /topups")).toBe(0);

    const tooLow = mockFetch(routes({ "GET /topups/quote": () => json({ ...QUOTE_OK, usd_amount: "5.00", amount_allowed: false }) }));
    const low = await (await connect({ key: TEST_KEY, fetch: tooLow.fetch })).call("psyke_create_topup", { usd_amount: 5, pay_currency: "usdttrc20" });
    expect(low.data.next_step).toMatch(/outside the allowed range \(15\.00 to 10000\.00 USD\)/);
  });

  it("psyke_create_topup with confirm_create: true creates one invoice and says no money moved", async () => {
    const m = mockFetch(routes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_create_topup", { usd_amount: 25.5, pay_currency: "USDTTRC20", confirm_create: true });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      dry_run: false,
      invoice_created: true,
      money_moved: false,
      topup_id: "5077125051",
      pay_address: TOPUP_OK.pay_address,
      pay_amount: "25.31",
      pay_currency: "usdttrc20",
      network: "trx",
      expires_at: TOPUP_OK.expires_at,
      invoice_url: TOPUP_OK.invoice_url,
    });
    expect(r.data.warning).toMatch(/Send exactly 25\.31 usdttrc20 to pay_address, on the trx network/);
    expect(r.data.warning).toMatch(/different network/);
    expect(r.data.note).toMatch(/moved no money/);
    expect(r.data.next_step).toMatch(/psyke_get_topup with topup_id "5077125051"/);
    // Straight to the POST: no quote request in between.
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]?.method).toBe("POST");
    expect(m.calls[0]?.url).toBe(`${BASE}/topups`);
    expect(JSON.parse(String(m.calls[0]?.body))).toEqual({ usd_amount: "25.50", pay_currency: "usdttrc20" });
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
  });

  it("words the warning honestly when the API names no network, amount or expiry", async () => {
    const m = mockFetch(routes({ "POST /topups": () => json({ ...TOPUP_OK, network: null, expires_at: null, pay_amount: null, invoice_url: null }, 201) }));
    const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
    expect(r.data).toMatchObject({ network: null, expires_at: null, pay_amount: null, invoice_url: null });
    expect(r.data.warning).not.toMatch(/null/);
    expect(r.data.warning).toMatch(/the network this pay_currency code names/);
    expect(r.data.warning).toMatch(/Pay soon/);
  });

  it("does not accept anything but the boolean true, and validates locally before any request", async () => {
    const m = mockFetch(routes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    for (const value of ["true", 1]) await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: value });
    expect(m.count("POST /topups")).toBe(0);
    const before = m.calls.length;
    for (const args of [
      { usd_amount: 25.555, pay_currency: "usdttrc20", confirm_create: true },
      { usd_amount: 0.001, pay_currency: "usdttrc20", confirm_create: true },
      { usd_amount: 25, pay_currency: "usdt trc20", confirm_create: true },
      { usd_amount: 25, pay_currency: "../x", confirm_create: true },
      { usd_amount: -5, pay_currency: "usdttrc20", confirm_create: true },
    ]) {
      const r = await call("psyke_create_topup", args);
      expect(r.isError).toBe(true);
    }
    expect((await call("psyke_get_topup", { topup_id: "../balance" })).data.error.code).toBe("VALIDATION_ERROR");
    expect(m.calls).toHaveLength(before);
  });

  it("maps every documented top-up error, with its extra fields", async () => {
    const cases: Array<[number, Record<string, unknown>, RegExp]> = [
      [400, { code: "VALIDATION_ERROR", message: "usd_amount is required: a number with at most 2 decimal places." }, /malformed/],
      [400, { code: "AMOUNT_TOO_LOW", message: "Minimum top-up amount is $15.", min_topup_usd: "15.00" }, /below the minimum top-up/],
      [400, { code: "AMOUNT_TOO_HIGH", message: "Maximum top-up amount is $10000.", max_topup_usd: "10000.00" }, /above the maximum top-up/],
      [400, { code: "UNSUPPORTED_CURRENCY", message: "Unsupported pay_currency.", supported_pay_currencies: ["usdttrc20", "btc"] }, /supported_pay_currencies/],
      [429, { code: "TOO_MANY_OPEN_TOPUPS", message: "Too many unpaid top-ups were created in the last hour. Pay an existing one or retry later." }, /Pay one of the existing invoices \(psyke_get_topup/],
      [400, { code: "PAYMENT_REJECTED", message: "The payment could not be created for this currency and amount." }, /Try a larger usd_amount or another pay_currency/],
      [502, { code: "PAYMENT_UNAVAILABLE", message: "Unable to create the payment right now. Please retry." }, /Try again in a minute/],
    ];
    for (const [status, body, hint] of cases) {
      const m = mockFetch({ "POST /topups": () => json(body, status) });
      const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code: body.code, http_status: status, message: body.message });
      expect(r.data.error.hint).toMatch(hint);
      expect(r.data).toMatchObject({ invoice_created: false, money_moved: false });
      for (const extra of ["min_topup_usd", "max_topup_usd", "supported_pay_currencies"]) {
        if (extra in body) expect(r.data.error[extra]).toEqual(body[extra]);
      }
      expect(m.calls).toHaveLength(1);
    }

    const quoteErrors: Array<[number, Record<string, unknown>, RegExp]> = [
      [400, { code: "VALIDATION_ERROR", message: "pay_currency is required." }, /malformed/],
      [400, { code: "UNSUPPORTED_CURRENCY", message: "Unsupported pay_currency.", supported_pay_currencies: ["usdttrc20"] }, /supported_pay_currencies/],
      [502, { code: "QUOTE_UNAVAILABLE", message: "Unable to load a payment quote right now." }, /could not give a quote/],
    ];
    for (const [status, body, hint] of quoteErrors) {
      const m = mockFetch({ "GET /topups/quote": () => json(body, status) });
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
      for (const r of [await call("psyke_topup_quote", { pay_currency: "doge" }), await call("psyke_create_topup", { usd_amount: 25, pay_currency: "doge" })]) {
        expect(r.isError).toBe(true);
        expect(r.data.error).toMatchObject({ code: body.code, http_status: status });
        expect(r.data.error.hint).toMatch(hint);
        expect(r.data.invoice_created).toBe(false);
      }
    }
  });

  it("TOO_MANY_OPEN_TOPUPS says to pay or wait for an existing invoice, for every cause, and never to keep creating", async () => {
    const messages = [
      "Too many unpaid top-ups were created in the last hour. Pay an existing one or retry later.",
      "This account has 3 unpaid top-ups from the last 24 hours. Pay an existing one.",
      "Another top-up request for this account is in progress.",
    ];
    for (const message of messages) {
      const m = mockFetch({ "POST /topups": () => json({ code: "TOO_MANY_OPEN_TOPUPS", message }, 429) });
      const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code: "TOO_MANY_OPEN_TOPUPS", http_status: 429, message });
      const hint: string = r.data.error.hint;
      expect(hint).toMatch(/last hour and the last 24 hours/);
      expect(hint).toMatch(/another top-up request for this account is still in progress/);
      expect(hint).toMatch(/Do not keep creating invoices/);
      expect(hint).toMatch(/cannot be cancelled/);
      expect(hint).toMatch(/psyke_get_topup/);
      expect(hint).toMatch(/one at a time/);
      expect(hint).not.toMatch(/wait up to an hour/);
      expect(r.data).toMatchObject({ invoice_created: false, money_moved: false });
      expect(r.text).not.toContain(TEST_KEY);
      expect(m.calls).toHaveLength(1);
    }
  });

  it("warns before and after creating an invoice not to create invoices that will not be paid", async () => {
    const m = mockFetch({ "GET /topups/quote": () => json(QUOTE_OK), "POST /topups": () => json(TOPUP_OK, 201) });
    const { client, call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const tools = (await client.listTools()).tools;
    const description = tools.find((t) => t.name === "psyke_create_topup")?.description ?? "";
    expect(description).toMatch(/only when the user is going to pay it/);
    expect(description).toMatch(/cannot be cancelled/);
    expect(description).toMatch(/TOO_MANY_OPEN_TOPUPS/);
    const dry = await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20" });
    expect(dry.data.next_step).toMatch(/do not create one the user will not pay/);
    const made = await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
    expect(made.data.next_step).toMatch(/every 30 to 60 seconds/);
    expect(made.data.next_step).toMatch(/Do not create another invoice for this payment/);
  });

  it("psyke_get_topup tells callers that polling faster than the server refreshes is pointless", async () => {
    let status: Record<string, unknown> = TOPUP_STATUS;
    const m = mockFetch({ "GET /topups/5077125051": () => json(status) });
    const { client, call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const description = (await client.listTools()).tools.find((t) => t.name === "psyke_get_topup")?.description ?? "";
    expect(description).toMatch(/every 30 to 60 seconds/);
    expect(description).toMatch(/at most once every 5 seconds/);
    expect(description).toMatch(/Keep polling a top-up the user says they paid/);

    const waiting = await call("psyke_get_topup", { topup_id: "5077125051" });
    expect(waiting.data.is_final).toBe(false);
    expect(waiting.data.poll_interval).toMatch(/every 30 to 60 seconds/);
    expect(waiting.data.poll_interval).toMatch(/at most once every 5 seconds/);
    expect(waiting.data.next_step).toMatch(/30 to 60 seconds/);
    expect(waiting.text).not.toMatch(/about a minute/);

    status = { ...TOPUP_STATUS, status: "confirming" };
    const confirming = await call("psyke_get_topup", { topup_id: "5077125051" });
    expect(confirming.data.next_step).toMatch(/Poll again in 30 to 60 seconds/);
    expect(confirming.data.poll_interval).toBeDefined();

    status = { ...TOPUP_STATUS, status: "finished", credited: true, credited_usd: "25.00", balance: "25.000000" };
    const done = await call("psyke_get_topup", { topup_id: "5077125051" });
    expect(done.data.is_final).toBe(true);
    expect(done.data.poll_interval).toBeUndefined();
    expect(done.data.next_step).toMatch(/Stop polling/);
    // One request per call: the server never polls by itself.
    expect(m.calls).toHaveLength(3);
  });

  it("surfaces a throttled 429 with Retry-After and a rejected key, and never retries by itself", async () => {
    const throttled = () => json({ message: "Request was throttled. Expected available in 37 seconds.", code: "throttled", is_error: true }, 429, { "retry-after": "37" });
    const m = mockFetch({ "GET /topups/quote": throttled, "POST /topups": throttled, "GET /topups/5077125051": throttled, "POST /accounts/link-code": throttled });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    for (const [name, args] of [
      ["psyke_topup_quote", { pay_currency: "usdttrc20" }],
      ["psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true }],
      ["psyke_get_topup", { topup_id: "5077125051" }],
      ["psyke_link_web_account", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: 37 });
      expect(r.data.error.hint).toMatch(/Wait at least 37 seconds/);
    }
    expect(m.calls).toHaveLength(4);

    const denied = mockFetch({ "POST /topups": () => json({ code: "INVALID_API_KEY", message: "API key required." }, 401) });
    const r = await (await connect({ key: TEST_KEY, fetch: denied.fetch })).call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
    expect(r.data.error).toMatchObject({ code: "INVALID_API_KEY", http_status: 401 });
    expect(r.data.invoice_created).toBe(false);
  });

  it("reports a lost answer to POST /topups as unknown, with no money moved", async () => {
    const failing: FetchLike = async () => {
      throw new Error("connection reset");
    };
    const r = await (await connect({ key: TEST_KEY, fetch: failing })).call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true });
    expect(r.isError).toBe(true);
    expect(r.data).toMatchObject({ invoice_created: "unknown", money_moved: false });
    expect(r.data.next_step).toMatch(/may or may not exist/);
    expect(r.data.next_step).toMatch(/No money has moved/);
  });

  it("psyke_get_topup decides on credited, not on status", async () => {
    const poll = async (body: Record<string, unknown>) => {
      const m = mockFetch({ "GET /topups/5077125051": () => json({ ...TOPUP_STATUS, ...body }) });
      const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_get_topup", { topup_id: "5077125051" });
      expect(r.isError).toBe(false);
      expect(m.calls[0]?.url).toBe(`${BASE}/topups/5077125051`);
      return r.data;
    };
    const waiting = await poll({});
    expect(waiting).toMatchObject({ credited: false, credited_usd: "0.00", balance: "0.000000", status: "waiting", is_final: false });
    expect(waiting.next_step).toMatch(/^Not credited\. No payment has been seen yet/);

    const credited = await poll({ status: "finished", credited: true, credited_usd: "25.00", balance: "25.000000" });
    expect(credited).toMatchObject({ credited: true, fully_credited: true, credited_usd: "25.00", balance: "25.000000", is_final: true });
    expect(credited.next_step).toMatch(/^Credited: 25\.00 USD was added and the wallet balance is 25\.000000 USD/);

    // "finished" alone is not a credit.
    const finishedNotCredited = await poll({ status: "finished", credited: false });
    expect(finishedNotCredited.is_final).toBe(false);
    expect(finishedNotCredited.next_step).toMatch(/^Not credited yet\..*Do not pay again/);
    // A credit counts whatever the status says.
    expect((await poll({ status: "waiting", credited: true, credited_usd: "25.00", balance: "25.000000" })).next_step).toMatch(/^Credited: 25\.00 USD/);
    // A payment that arrived in part is credited in part: that is not the end, and it is not reported as the full amount.
    const partial = await poll({ status: "partially_paid", credited: true, credited_usd: "10.00", balance: "10.000000" });
    expect(partial).toMatchObject({ credited: true, fully_credited: false, credited_usd: "10.00", is_final: false });
    expect(partial.next_step).toMatch(/^Partly credited: 10\.00 of 25\.00 USD was added/);
    expect(partial.next_step).not.toMatch(/Stop polling/);
    const partialEnded = await poll({ status: "expired", credited: true, credited_usd: "10.00", balance: "10.000000" });
    expect(partialEnded).toMatchObject({ fully_credited: false, is_final: true });
    expect(partialEnded.next_step).toMatch(/nothing more will be added/);
    expect(waiting.fully_credited).toBe(false);

    for (const status of ["confirming", "confirmed", "sending"]) expect((await poll({ status })).next_step).toMatch(/being confirmed/);
    expect((await poll({ status: "partially_paid" })).next_step).toMatch(/Less than the invoice amount/);
    for (const status of ["failed", "refunded", "expired", "canceled"]) {
      const ended = await poll({ status });
      expect(ended.is_final).toBe(true);
      expect(ended.next_step).toMatch(new RegExp(`this top-up is over \\(${status}\\)\\. Do not send money`));
    }
    expect((await poll({ status: "something_new" })).next_step).toMatch(/^Not credited yet/);
  });

  it("psyke_get_topup explains an unknown id as a top-up, not as an order", async () => {
    const m = mockFetch({ "GET /topups/404404": () => json({ code: "NOT_FOUND", message: "Top-up not found." }, 404) });
    const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_get_topup", { topup_id: "404404" });
    expect(r.data.error).toMatchObject({ code: "NOT_FOUND", http_status: 404 });
    expect(r.data.error.hint).toMatch(/No top-up with this id/);
    expect(r.data.error.hint).not.toMatch(/order/);
  });
});

describe("psyke_link_web_account", () => {
  const LINK = { code: "ABCD2345", link_url: "https://p-syke.com/en/link-account?code=ABCD2345", expires_at: "2026-12-10T12:15:00+00:00", expires_in: 900 };

  it("returns the one-time link and how to use it", async () => {
    const m = mockFetch({ "POST /accounts/link-code": () => json(LINK, 201) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_link_web_account");
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ link_url: LINK.link_url, expires_at: LINK.expires_at, expires_in_seconds: 900, single_use: true });
    expect(r.data.instructions).toMatch(/while signed in at https:\/\/p-syke\.com\//);
    expect(r.data.instructions).toMatch(/works once and expires in 15 minutes/);
    // An account links once, to one web user: nothing may say otherwise.
    expect(r.data.instructions).toMatch(/links once, to one web user/);
    expect(r.data.next_step).toMatch(/No further link can be issued after that/);
    expect(r.data.next_step).toMatch(/expired or was lost before it was used/);
    expect(r.text).not.toMatch(/also belongs/);
    expect(r.text).not.toMatch(/Anyone who opens it/);
    expect(m.calls[0]?.url).toBe(`${BASE}/accounts/link-code`);
    expect(m.calls[0]?.method).toBe("POST");
    expect(JSON.parse(String(m.calls[0]?.body))).toEqual({});
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBe(TEST_KEY);

    await call("psyke_link_web_account", { lang: "KO" });
    expect(JSON.parse(String(m.calls[1]?.body))).toEqual({ lang: "ko" });
    const bad = await call("psyke_link_web_account", { lang: "../../x" });
    expect(bad.isError).toBe(true);
    expect(m.calls).toHaveLength(2);
  });

  it("describes linking as once, to one web user, with the original key only", async () => {
    const { client } = await connect({ key: TEST_KEY, fetch: mockFetch({}).fetch });
    const description = (await client.listTools()).tools.find((t) => t.name === "psyke_link_web_account")?.description ?? "";
    expect(description).toMatch(/links once, to exactly one web user/);
    expect(description).toMatch(/ALREADY_LINKED/);
    expect(description).toMatch(/LINK_KEY_NOT_ALLOWED/);
    expect(description).toMatch(/while it is unused or expired, a new call gives a new link/);
  });

  it("maps ALREADY_LINKED: no more links, manage the account on the website", async () => {
    const m = mockFetch({
      "POST /accounts/link-code": () => json({ code: "ALREADY_LINKED", message: "This account is already linked to a web account and is managed at the website." }, 409),
    });
    const file = credsPath();
    await writeCreds(file);
    const r = await (await connect({ fetch: m.fetch, credentialsFile: file })).call("psyke_link_web_account");
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: "ALREADY_LINKED", http_status: 409 });
    expect(r.data.error.hint).toMatch(/already linked to a web account/);
    expect(r.data.error.hint).toMatch(/links once, to one web user/);
    expect(r.data.error.hint).toMatch(/no further link can be issued/);
    expect(r.data.error.hint).toContain("https://p-syke.com/");
    expect(r.data.error.hint).not.toMatch(/call .* again/i);
    expect(r.data.link_created).toBe(false);
    expect(r.text).not.toContain(FILE_KEY);
    expect(m.calls).toHaveLength(1);
  });

  it("maps LINK_KEY_NOT_ALLOWED: only the key psyke_create_account saved can link", async () => {
    const refused = () => json({ code: "LINK_KEY_NOT_ALLOWED", message: "Only the API key created with this account can request a link code." }, 409);
    // A key from PSYKE_API_KEY (made on the website, or a replacement): say how to get back to the original key.
    const viaEnv = mockFetch({ "POST /accounts/link-code": refused });
    const r = await (await connect({ key: TEST_KEY, fetch: viaEnv.fetch })).call("psyke_link_web_account");
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: "LINK_KEY_NOT_ALLOWED", http_status: 409 });
    expect(r.data.error.hint).toMatch(/Only the API key that psyke_create_account originally saved/);
    expect(r.data.error.hint).toMatch(/created on the website or a replacement key/);
    expect(r.data.error.hint).toMatch(/it comes from PSYKE_API_KEY/);
    expect(r.data.error.hint).toMatch(/remove PSYKE_API_KEY/);
    expect(r.data.error.hint).toContain("https://p-syke.com/");
    expect(r.data.link_created).toBe(false);
    expect(r.text).not.toContain(TEST_KEY);
    expect(viaEnv.calls).toHaveLength(1);

    // A key from the credentials file: nothing about PSYKE_API_KEY to remove.
    const viaFile = mockFetch({ "POST /accounts/link-code": refused });
    const file = credsPath();
    await writeCreds(file);
    const f = await (await connect({ fetch: viaFile.fetch, credentialsFile: file })).call("psyke_link_web_account");
    expect(f.data.error.code).toBe("LINK_KEY_NOT_ALLOWED");
    expect(f.data.error.hint).not.toMatch(/remove PSYKE_API_KEY/);
    expect(f.data.link_created).toBe(false);
    expect(f.text).not.toContain(FILE_KEY);
  });

  it("maps NOT_INSTANT_ACCOUNT and a lost answer", async () => {
    const m = mockFetch({ "POST /accounts/link-code": () => json({ code: "NOT_INSTANT_ACCOUNT", message: "Only accounts created through POST /api/reseller/accounts can be linked this way." }, 409) });
    const r = await (await connect({ key: TEST_KEY, fetch: m.fetch })).call("psyke_link_web_account");
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: "NOT_INSTANT_ACCOUNT", http_status: 409 });
    expect(r.data.error.hint).toMatch(/created on the website/);
    expect(r.data.link_created).toBe(false);

    const failing: FetchLike = async () => {
      throw new Error("connection reset");
    };
    const lost = await (await connect({ key: TEST_KEY, fetch: failing })).call("psyke_link_web_account");
    expect(lost.data.link_created).toBe("unknown");
    expect(lost.data.next_step).toMatch(/again is safe/);
  });
});

describe("the whole instant start, in order", () => {
  it("create account, quote, invoice, poll until credited, link: one key, saved once, never shown", async () => {
    let polls = 0;
    const m = mockFetch({
      "POST /accounts": () => json(ACCOUNT_OK, 201),
      "GET /topups/quote": () => json(QUOTE_OK),
      "POST /topups": () => json(TOPUP_OK, 201),
      "GET /topups/5077125051": () => {
        polls += 1;
        return json(polls < 2 ? TOPUP_STATUS : { ...TOPUP_STATUS, status: "finished", credited: true, credited_usd: "25.00", balance: "25.000000" });
      },
      "GET /balance": () => json({ token_balance: "25.000000", currency: "USD" }),
      "POST /accounts/link-code": () => json({ code: "ABCD2345", link_url: "https://p-syke.com/en/link-account?code=ABCD2345", expires_at: "2026-12-10T12:15:00+00:00", expires_in: 900 }, 201),
    });
    const file = credsPath();
    const { call } = await connect({ fetch: m.fetch, credentialsFile: file });
    const before = await call("psyke_get_balance");
    expect(before.data.error.code).toBe("API_KEY_REQUIRED");
    const texts = [
      before,
      await call("psyke_create_account"),
      await call("psyke_create_account", { confirm_create: true }),
      await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20" }),
      await call("psyke_create_topup", { usd_amount: 25, pay_currency: "usdttrc20", confirm_create: true }),
      await call("psyke_get_topup", { topup_id: "5077125051" }),
      await call("psyke_get_topup", { topup_id: "5077125051" }),
      await call("psyke_get_balance"),
      await call("psyke_link_web_account"),
    ].map((r) => r.text);
    expect(JSON.parse(texts[6] as string).credited).toBe(true);
    expect(JSON.parse(texts[7] as string).token_balance).toBe("25.000000");
    expect(m.calls.map((c) => `${c.method} ${c.path.split("?")[0]}`)).toEqual([
      "POST /accounts",
      "GET /topups/quote",
      "POST /topups",
      "GET /topups/5077125051",
      "GET /topups/5077125051",
      "GET /balance",
      "POST /accounts/link-code",
    ]);
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBeUndefined();
    for (const c of m.calls.slice(1)) expect(c.headers["x-reseller-api-key"]).toBe(NEW_KEY);
    expect(texts.join("\n")).not.toContain(NEW_KEY);
  });
});
