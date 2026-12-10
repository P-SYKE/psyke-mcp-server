import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FALLBACK_SERVICES } from "../src/catalog.js";
import type { FetchLike } from "../src/client.js";
import { LineCollector, createServer, parseDelimitedLine } from "../src/server.js";
import { COUNTRIES, SERVICES, TEST_KEY, json, mockFetch, uploadedFile, usNumbers } from "./helpers.js";
import type { Route } from "./helpers.js";

interface Called {
  isError: boolean;
  text: string;
  data: any;
}

async function connect(opts: { key?: string; fetch?: FetchLike; baseUrl?: string; idempotencyKeys?: string[] } = {}) {
  const keys = [...(opts.idempotencyKeys ?? [])];
  const server = createServer({
    env: { PSYKE_API_KEY: opts.key, PSYKE_API_BASE_URL: opts.baseUrl },
    fetch: opts.fetch,
    version: "9.9.9",
    ...(opts.idempotencyKeys ? { generateIdempotencyKey: () => keys.shift() ?? "exhausted" } : {}),
    timeouts: { timeoutMs: 500, uploadTimeoutMs: 500, downloadTimeoutMs: 500 },
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Called> => {
    let result: any;
    try {
      result = await client.callTool({ name, arguments: args });
    } catch (error) {
      // Schema violations may surface as protocol errors, depending on the SDK version.
      return { isError: true, text: String((error as Error).message), data: null };
    }
    const text = (result.content as Array<{ type: string; text: string }>).map((c) => c.text).join("\n");
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { isError: result.isError === true, text, data };
  };
  return { client, call };
}

const ORDER_OK = { order_id: "20260702T034401344985Z", status: "queued", service_code: "tg-active", country: "US", input_count: 2000, cost: "0.800000", wallet_balance_after: "99.200000" };

function apiRoutes(extra: Record<string, Route> = {}): Record<string, Route> {
  return {
    "GET /services": () => json(SERVICES),
    "GET /countries": () => json(COUNTRIES),
    "GET /balance": () => json({ token_balance: "100.000000", currency: "USD" }),
    "POST /orders": () => json(ORDER_OK, 201),
    ...extra,
  };
}

let tmp: string;
beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "psyke-mcp-test-")));
});
afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("tool registration", () => {
  it("registers exactly the eight tools with truthful annotations", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      ["psyke_estimate_cost", "psyke_format_e164", "psyke_get_balance", "psyke_get_order", "psyke_get_result", "psyke_list_countries", "psyke_list_services", "psyke_submit_verification"],
    );
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toBeDefined();
    }
    expect(byName.psyke_format_e164?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    for (const name of ["psyke_estimate_cost", "psyke_list_services", "psyke_list_countries", "psyke_get_balance", "psyke_get_order"]) {
      expect(byName[name]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    }
    expect(byName.psyke_submit_verification?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    expect(byName.psyke_get_result?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    const submit = byName.psyke_submit_verification?.inputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
    expect(submit.properties.confirm_charge?.type).toBe("boolean");
    expect(submit.required ?? []).not.toContain("confirm_charge");
    const result = byName.psyke_get_result?.inputSchema as { properties: Record<string, { maximum?: number }> };
    expect(result.properties.preview_rows?.maximum).toBe(200);
  });
});

describe("keyless tools", () => {
  it("psyke_format_e164 works with no key and no network", async () => {
    const { call } = await connect();
    const r = await call("psyke_format_e164", { numbers: ["(415) 555-2671", "+1 415 555 2671", "nope", "+82 10 1234 5678"], default_country: "US" });
    expect(r.isError).toBe(false);
    expect(r.data.valid_e164).toEqual(["+14155552671", "+821012345678"]);
    expect(r.data.duplicates_removed).toBe(1);
    expect(r.data.invalid).toEqual([{ input: "nope", reason: "not_a_phone_number" }]);
    expect(r.data.stats).toMatchObject({ input_count: 4, valid_unique: 2, invalid_count: 1 });
  });

  it("psyke_format_e164 rejects an unknown region", async () => {
    const { call } = await connect();
    const r = await call("psyke_format_e164", { numbers: ["4155552671"], default_country: "ZZ" });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("UNKNOWN_REGION");
  });

  it("psyke_estimate_cost gives an indicative, dated estimate with no key", async () => {
    const { call } = await connect();
    const r = await call("psyke_estimate_cost", { service_code: "tg-active", count: 10000 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ service_code: "tg-active", count: 10000, price_per_number_usd: 0.0004, estimated_cost_usd: "4.000000", price_source: "indicative", price_as_of: "2026-12-10", meets_minimum_order: true });
    expect(r.data.notices.join(" ")).toMatch(/Indicative estimate/);
    expect(r.data.notices.join(" ")).toContain("https://p-syke.com/numbercheck/");
  });

  it("psyke_estimate_cost counts cleaned unique numbers and flags the minimum order", async () => {
    const { call } = await connect();
    const r = await call("psyke_estimate_cost", { service_code: "ws-registered", numbers: ["4155552671", "4155552671", "bad"], default_country: "US" });
    expect(r.data.count).toBe(1);
    expect(r.data.estimated_cost_usd).toBe("0.000015");
    expect(r.data.meets_minimum_order).toBe(false);
    expect(r.data.cleaning).toMatchObject({ duplicates_removed: 1, invalid_count: 1 });
  });

  it("psyke_estimate_cost requires exactly one of count / numbers and a known code", async () => {
    const { call } = await connect();
    expect((await call("psyke_estimate_cost", { service_code: "tg-active" })).data.error.code).toBe("VALIDATION_ERROR");
    expect((await call("psyke_estimate_cost", { service_code: "tg-active", count: 5, numbers: ["1"] })).data.error.code).toBe("VALIDATION_ERROR");
    const unknown = await call("psyke_estimate_cost", { service_code: "no-such-service", count: 5000 });
    expect(unknown.isError).toBe(true);
    expect(unknown.data.error.code).toBe("UNKNOWN_SERVICE");
  });

  it("psyke_estimate_cost uses the live price when a key is set", async () => {
    const m = mockFetch({ "GET /services": () => json({ services: [{ code: "tg-active", name: "Telegram active + registered", platform: "telegram", price_per_number: 0.0005 }] }) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_estimate_cost", { service_code: "tg-active", count: 2000 });
    expect(r.data).toMatchObject({ price_source: "live", price_per_number_usd: 0.0005, estimated_cost_usd: "1.000000" });
    expect(r.data.price_as_of).toBeUndefined();
    expect(m.count("GET /services")).toBe(1);
  });

  it("psyke_estimate_cost falls back to the snapshot when the live call fails, and says so", async () => {
    const m = mockFetch({ "GET /services": () => json({ message: "Request was throttled. Expected available in 9 seconds.", code: "throttled", is_error: true }, 429, { "retry-after": "9" }) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_estimate_cost", { service_code: "tg-active", count: 2000 });
    expect(r.isError).toBe(false);
    expect(r.data.price_source).toBe("indicative");
    expect(r.data.live_price_error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: 9 });
  });

  it("the offline snapshot only lists registration and number-hygiene services", () => {
    expect(FALLBACK_SERVICES.map((s) => s.code)).toEqual(["tg-active", "ws-active", "ws-registered", "facebook", "instagram", "amazon", "binance", "empty-number", "overseas-carrier"]);
  });
});

describe("paid tools without a key", () => {
  const paid: Array<[string, Record<string, unknown>]> = [
    ["psyke_list_services", {}],
    ["psyke_list_countries", {}],
    ["psyke_get_balance", {}],
    ["psyke_submit_verification", { service_code: "tg-active", country: "US", numbers: ["4155552671"], confirm_charge: true }],
    ["psyke_get_order", { order_id: "A1" }],
    ["psyke_get_result", { order_id: "A1" }],
  ];
  for (const [name, args] of paid) {
    it(`${name} returns the actionable no-key message and makes no request`, async () => {
      const m = mockFetch({});
      const { call } = await connect({ fetch: m.fetch });
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.data.error.code).toBe("API_KEY_REQUIRED");
      expect(r.text).toContain("PSYKE_API_KEY");
      expect(r.text).toContain("https://p-syke.com/numbercheck/");
      expect(r.text).toContain("https://p-syke.com/docs");
      expect(m.calls).toHaveLength(0);
    });
  }

  it("refuses a value that is not a PSYKE key without sending it anywhere", async () => {
    const m = mockFetch({});
    const { call } = await connect({ key: "sk-some-other-secret-value", fetch: m.fetch });
    const r = await call("psyke_get_balance");
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("INVALID_API_KEY_FORMAT");
    expect(r.text).not.toContain("sk-some-other");
    expect(m.calls).toHaveLength(0);
  });

  it("refuses a non-https base URL without sending the key", async () => {
    const m = mockFetch({});
    const { call } = await connect({ key: TEST_KEY, baseUrl: "http://example.test/api", fetch: m.fetch });
    const r = await call("psyke_get_balance");
    expect(r.data.error.code).toBe("INVALID_BASE_URL");
    expect(m.calls).toHaveLength(0);
  });
});

describe("read tools with a key", () => {
  it("lists services, countries (with filter) and the balance", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const services = await call("psyke_list_services");
    expect(services.data.services).toEqual([
      { code: "tg-active", name: "Telegram active + registered", platform: "telegram", price_per_number: 0.0004 },
      { code: "ws-registered", name: "WhatsApp registered check", platform: "whatsapp", price_per_number: 0.00001544 },
    ]);
    expect((await call("psyke_list_countries")).data.countries).toHaveLength(3);
    expect((await call("psyke_list_countries", { query: "kor" })).data.countries).toEqual([{ code: "KR", name: "Korea", area_code: "82" }]);
    expect((await call("psyke_list_countries", { query: "+1" })).data.countries).toEqual([{ code: "US", name: "United States of America", area_code: "1" }]);
    expect((await call("psyke_list_countries", { query: "tp" })).data.matched).toBe(1);
    expect((await call("psyke_get_balance")).data).toEqual({ token_balance: "100.000000", currency: "USD" });
    for (const c of m.calls) expect(c.headers["x-reseller-api-key"]).toBe(TEST_KEY);
  });

  it("polls an order and says what to do next", async () => {
    const order = { order_id: "A1", status: "running", service_code: "tg-active", country: "US", input_count: 2000, result_count: 0, result_suspect: false, created_at: "2026-07-02T03:44:01.344985+00:00", completed_at: null, failure_message: "" };
    const m = mockFetch({ "GET /orders/A1": () => json(order) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_get_order", { order_id: "A1" });
    expect(r.data).toMatchObject({ ...order, is_final: false });
    expect(r.data.next_step).toMatch(/30 to 60 seconds/);
  });

  it("maps upstream errors to tool errors with code, message and retry-after", async () => {
    const m = mockFetch({
      "GET /balance": () => json({ message: "Request was throttled. Expected available in 12 seconds.", code: "throttled", is_error: true }, 429, { "retry-after": "12" }),
      "GET /services": () => json({ message: "invalid api key", code: "authentication_failed", is_error: true }, 401),
      "GET /orders/A1/result": () => json({ code: "NOT_READY", message: "Result not ready (status: running)." }, 409),
      "GET /orders/A2/result": () => json({ code: "RESULT_UNAVAILABLE", message: "Result could not be retrieved. Contact support with this order_id." }, 500),
    });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });

    const throttled = await call("psyke_get_balance");
    expect(throttled.isError).toBe(true);
    expect(throttled.data.error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: 12, message: "Request was throttled. Expected available in 12 seconds." });
    expect(throttled.data.error.hint).toMatch(/12 seconds/);

    const unauthorized = await call("psyke_list_services");
    expect(unauthorized.data.error).toMatchObject({ code: "authentication_failed", http_status: 401 });
    expect(unauthorized.data.error.hint).toMatch(/PSYKE_API_KEY/);

    const notReady = await call("psyke_get_result", { order_id: "A1" });
    expect(notReady.data.error).toMatchObject({ code: "NOT_READY", http_status: 409 });
    expect(notReady.data.error.hint).toMatch(/psyke_get_order/);

    const unavailable = await call("psyke_get_result", { order_id: "A2" });
    expect(unavailable.data.error).toMatchObject({ code: "RESULT_UNAVAILABLE", http_status: 500 });

    const missing = await call("psyke_get_order", { order_id: "nope" });
    expect(missing.data.error).toMatchObject({ code: "NOT_FOUND", http_status: 404 });

    for (const r of [throttled, unauthorized, notReady, unavailable, missing]) expect(r.text).not.toContain(TEST_KEY);
  });

  it("never returns the API key, even when the server echoes it", async () => {
    const m = mockFetch({
      "GET /balance": () => json({ token_balance: `leak ${TEST_KEY}`, currency: "USD" }),
      "GET /orders/A1": () => json({ code: "NOT_FOUND", message: `no order for ${TEST_KEY}` }, 404),
    });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const a = await call("psyke_get_balance");
    const b = await call("psyke_get_order", { order_id: "A1" });
    expect(a.text).not.toContain(TEST_KEY);
    expect(a.text).toContain("[REDACTED]");
    expect(b.text).not.toContain(TEST_KEY);
  });
});

describe("psyke_submit_verification", () => {
  const base = { service_code: "tg-active", country: "US" };

  it("returns a dry-run estimate and posts nothing when confirm_charge is omitted or false", async () => {
    for (const confirm of [undefined, false]) {
      const m = mockFetch(apiRoutes());
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["generated-key-1"] });
      const args: Record<string, unknown> = { ...base, numbers: usNumbers(2000) };
      if (confirm !== undefined) args.confirm_charge = confirm;
      const r = await call("psyke_submit_verification", args);
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ dry_run: true, charged: false, order_created: false, idempotency_key: "generated-key-1" });
      expect(r.data.estimate).toMatchObject({ count: 2000, price_per_number_usd: 0.0004, estimated_cost_usd: "0.800000" });
      expect(r.data.wallet).toMatchObject({ token_balance: "100.000000", covers_estimate: true });
      expect(r.data.next_step).toContain("confirm_charge: true");
      expect(r.data.next_step).toContain("generated-key-1");
      expect(m.calls.filter((c) => c.method !== "GET")).toHaveLength(0);
      expect(m.count("POST /orders")).toBe(0);
    }
  });

  it("does not accept anything but the boolean true as confirmation", async () => {
    for (const confirm of ["true", 1, "yes", null, { value: true }, [true]]) {
      const m = mockFetch(apiRoutes());
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
      const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: confirm });
      expect(m.count("POST /orders")).toBe(0);
      expect(r.data?.charged === true).toBe(false);
    }
  });

  it("posts once with confirm_charge: true, uploading cleaned digits and a generated Idempotency-Key", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["generated-key-2"] });
    const numbers = [...usNumbers(2000), "4155550000", "garbage"];
    const r = await call("psyke_submit_verification", { ...base, country: "us", numbers, confirm_charge: true });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ dry_run: false, charged: true, replayed: false, idempotency_key: "generated-key-2", order: ORDER_OK });
    expect(r.data.local_counts).toMatchObject({ source: "numbers", submitted: 2002, valid_unique: 2000, duplicates_removed: 1, invalid: 1 });
    expect(r.data.next_step).toContain(ORDER_OK.order_id);
    expect(m.count("POST /orders")).toBe(1);
    const post = m.calls.find((c) => c.method === "POST");
    expect(post?.headers["idempotency-key"]).toBe("generated-key-2");
    expect(post?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
    const form = post?.body as FormData;
    expect(form.get("service_code")).toBe("tg-active");
    expect(form.get("country")).toBe("US");
    const lines: string[] = (await uploadedFile(form).text()).trim().split("\n");
    expect(lines).toHaveLength(2000);
    expect(lines[0]).toBe("14155550000");
    expect(lines.every((l) => /^1415555\d{4}$/.test(l))).toBe(true);
    // The catalog was validated before the charge.
    const order = m.calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf("POST /orders")).toBeGreaterThan(order.indexOf("GET /services"));
    expect(order.indexOf("POST /orders")).toBeGreaterThan(order.indexOf("GET /countries"));
  });

  it("uses the caller's idempotency_key and generates a fresh one per call otherwise", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["auto-1", "auto-2"] });
    const numbers = usNumbers(2000);
    const a = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true, idempotency_key: "caller-key" });
    const b = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true });
    const c = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true });
    const d = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true, idempotency_key: "caller-key" });
    expect([a, b, c, d].map((r) => r.data.idempotency_key)).toEqual(["caller-key", "auto-1", "auto-2", "caller-key"]);
    expect(m.calls.filter((x) => x.method === "POST").map((x) => x.headers["idempotency-key"])).toEqual(["caller-key", "auto-1", "auto-2", "caller-key"]);
  });

  it("generates a UUID key by default", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000) });
    expect(r.data.idempotency_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("reports a replay prominently and flags a mismatch with the request", async () => {
    const m = mockFetch(apiRoutes({ "POST /orders": () => json({ ...ORDER_OK, status: "running", service_code: "ws-registered", replayed: true }, 200) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, idempotency_key: "caller-key" });
    expect(r.data).toMatchObject({ charged: false, replayed: true });
    expect(r.data.warnings[0]).toMatch(/^REPLAYED/);
    expect(r.data.warnings.join(" ")).toMatch(/original order differs/);
    expect(m.count("POST /orders")).toBe(1);
  });

  it("validates everything locally before any request", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = usNumbers(2000);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...base, numbers: usNumbers(10), confirm_charge: true }, "MIN_NUMBERS"],
      [{ ...base, confirm_charge: true }, "VALIDATION_ERROR"],
      [{ ...base, numbers, input_file_path: "/tmp/x.txt", confirm_charge: true }, "VALIDATION_ERROR"],
      [{ ...base, service_code: "tg active!", numbers, confirm_charge: true }, "UNKNOWN_SERVICE"],
      [{ ...base, country: "1A", numbers, confirm_charge: true }, "UNKNOWN_COUNTRY"],
      [{ ...base, numbers, confirm_charge: true, idempotency_key: "bad\nkey" }, "VALIDATION_ERROR"],
      [{ ...base, input_file_path: "relative/list.txt", confirm_charge: true }, "INVALID_PATH"],
      [{ ...base, input_file_path: path.join(tmp, "..", "list.txt"), confirm_charge: true }, "INVALID_PATH"],
      [{ ...base, input_file_path: `${tmp}/../list.txt`, confirm_charge: true }, "INVALID_PATH"],
      [{ ...base, input_file_path: path.join(tmp, "missing.txt"), confirm_charge: true }, "FILE_NOT_READABLE"],
      [{ ...base, input_file_path: tmp, confirm_charge: true }, "INVALID_FILE"],
    ];
    for (const [args, code] of cases) {
      const r = await call("psyke_submit_verification", args);
      expect(r.isError, JSON.stringify(args).slice(0, 80)).toBe(true);
      if (code === "INVALID_PATH" && args.input_file_path === path.join(tmp, "..", "list.txt")) {
        // path.join already collapsed the "..": the file simply does not exist.
        expect(["INVALID_PATH", "FILE_NOT_READABLE"]).toContain(r.data.error.code);
      } else {
        expect(r.data.error.code).toBe(code);
      }
      expect(r.data.charged).toBe(false);
    }
    expect(m.calls).toHaveLength(0);
  });

  it("rejects an idempotency_key longer than 64 characters without any request", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, idempotency_key: "k".repeat(65) });
    expect(r.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
  });

  it("checks service and country against the live catalog before posting", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = usNumbers(2000);
    const service = await call("psyke_submit_verification", { service_code: "no-such-service", country: "US", numbers, confirm_charge: true });
    expect(service.data.error.code).toBe("UNKNOWN_SERVICE");
    expect(service.data.error.message).toContain("tg-active");
    const country = await call("psyke_submit_verification", { service_code: "tg-active", country: "ZZ", numbers: numbers.map((n) => `+1${n}`), confirm_charge: true });
    expect(country.data.error.code).toBe("UNKNOWN_COUNTRY");
    expect(m.count("POST /orders")).toBe(0);
  });

  it("does not post when the catalog check itself fails", async () => {
    const m = mockFetch(apiRoutes({ "GET /services": () => json({ message: "invalid api key", code: "authentication_failed", is_error: true }, 401) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
    expect(r.data.error.code).toBe("authentication_failed");
    expect(r.data.charged).toBe(false);
    expect(m.count("POST /orders")).toBe(0);
  });

  it("surfaces upstream order errors as not charged", async () => {
    const errors: Array<[number, string, string]> = [
      [400, "MIN_NUMBERS", "Minimum 2000 valid numbers required (got 10)."],
      [400, "UNKNOWN_COUNTRY", "Unknown country 'US'."],
      [400, "FILE_TOO_LARGE", "file exceeds 20 MB."],
      [402, "INSUFFICIENT_BALANCE", "Insufficient token balance. Please top up and retry."],
      [409, "NOT_QUEUEABLE", "Order could not be queued."],
      [503, "ORDER_REF_CONFLICT", "Could not allocate a unique order id. Please retry."],
    ];
    for (const [status, code, message] of errors) {
      const m = mockFetch(apiRoutes({ "POST /orders": () => json({ code, message }, status) }));
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["k-err"] });
      const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code, http_status: status, message });
      expect(r.data.charged).toBe(false);
      expect(r.data.idempotency_key).toBe("k-err");
      expect(m.count("POST /orders")).toBe(1);
    }
  });

  it("maps 429 on submit with Retry-After and does not retry by itself", async () => {
    const m = mockFetch(apiRoutes({ "POST /orders": () => json({ message: "Request was throttled. Expected available in 30 seconds.", code: "throttled", is_error: true }, 429, { "retry-after": "30" }) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
    expect(r.data.error).toMatchObject({ code: "throttled", http_status: 429, retry_after_seconds: 30 });
    expect(r.data.charged).toBe(false);
    expect(m.count("POST /orders")).toBe(1);
  });

  it("reports an unknown charge state after a timeout and tells the caller to reuse the key", async () => {
    const m = mockFetch(
      apiRoutes({
        "POST /orders": (c) =>
          new Promise<Response>((_resolve, reject) => {
            void c;
            setTimeout(() => reject(new DOMException("aborted", "AbortError")), 700);
          }),
      }),
    );
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["k-timeout"] });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("TIMEOUT");
    expect(r.data.charged).toBe("unknown");
    expect(r.data.idempotency_key).toBe("k-timeout");
    expect(r.data.next_step).toContain("k-timeout");
    expect(m.count("POST /orders")).toBe(1);
  });

  it("does not claim 'not charged' for an error page that did not come from the API", async () => {
    for (const status of [408, 502]) {
      const m = mockFetch(apiRoutes({ "POST /orders": () => new Response("<html>proxy error</html>", { status, headers: { "content-type": "text/html" } }) }));
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch, idempotencyKeys: ["k-proxy"] });
      const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code: `HTTP_${status}`, http_status: status });
      expect(r.data.charged).toBe("unknown");
      expect(r.data.next_step).toContain("k-proxy");
      expect(m.count("POST /orders")).toBe(1);
    }
  });

  it("uploads a number-list file unchanged", async () => {
    const file = path.join(tmp, "list.txt");
    const content = `${usNumbers(2000).map((n) => `1${n}`).join("\n")}\n`;
    await fs.writeFile(file, content);
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const dry = await call("psyke_submit_verification", { ...base, input_file_path: file });
    expect(dry.data).toMatchObject({ dry_run: true, charged: false });
    expect(dry.data.local_counts).toMatchObject({ source: "input_file_path", non_empty_lines: 2000, valid_unique: 2000 });
    expect(m.count("POST /orders")).toBe(0);
    const r = await call("psyke_submit_verification", { ...base, input_file_path: file, confirm_charge: true, idempotency_key: dry.data.idempotency_key });
    expect(r.data.charged).toBe(true);
    const post = m.calls.find((c) => c.method === "POST");
    expect(post?.headers["idempotency-key"]).toBe(dry.data.idempotency_key);
    expect(await uploadedFile(post?.body).text()).toBe(content);
  });

  it("refuses files that are not plain number lists, symlinks, empty or oversized files", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });

    const secret = path.join(tmp, "secret.txt");
    await fs.writeFile(secret, "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n");
    const notList = await call("psyke_submit_verification", { ...base, input_file_path: secret, confirm_charge: true });
    expect(notList.data.error.code).toBe("NOT_A_NUMBER_LIST");
    expect(notList.text).not.toContain("MIIEvQ");

    const real = path.join(tmp, "real.txt");
    await fs.writeFile(real, `${usNumbers(2000).join("\n")}\n`);
    const link = path.join(tmp, "link.txt");
    await fs.symlink(real, link);
    const viaLink = await call("psyke_submit_verification", { ...base, input_file_path: link, confirm_charge: true });
    expect(viaLink.data.error.code).toBe("INVALID_FILE");

    const empty = path.join(tmp, "empty.txt");
    await fs.writeFile(empty, "");
    expect((await call("psyke_submit_verification", { ...base, input_file_path: empty, confirm_charge: true })).data.error.code).toBe("EMPTY_FILE");

    const big = path.join(tmp, "big.txt");
    const handle = await fs.open(big, "w");
    await handle.truncate(20 * 1024 * 1024 + 1);
    await handle.close();
    expect((await call("psyke_submit_verification", { ...base, input_file_path: big, confirm_charge: true })).data.error.code).toBe("FILE_TOO_LARGE");

    const binary = path.join(tmp, "binary.txt");
    await fs.writeFile(binary, Buffer.from([0xff, 0xfe, 0x00, 0x31, 0x0a]));
    expect((await call("psyke_submit_verification", { ...base, input_file_path: binary, confirm_charge: true })).data.error.code).toBe("INVALID_FILE");

    const short = path.join(tmp, "short.txt");
    await fs.writeFile(short, "14155550001\n14155550002\n");
    expect((await call("psyke_submit_verification", { ...base, input_file_path: short, confirm_charge: true })).data.error.code).toBe("MIN_NUMBERS");

    expect(m.calls).toHaveLength(0);
  });

  it("warns when numbers do not carry the calling code of the chosen country", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { service_code: "tg-active", country: "KR", numbers: usNumbers(2000).map((n) => `+1${n}`) });
    expect(r.data.dry_run).toBe(true);
    expect(r.data.warnings.join(" ")).toMatch(/2000 of 2000 numbers do not start with calling code 82/);
  });
});

describe("psyke_get_result", () => {
  function csvOf(rows: number): string {
    const lines = ["phone,telegram_id,username"];
    for (let i = 0; i < rows; i += 1) lines.push(`1415555${String(i).padStart(4, "0")},${1000 + i},user${i}`);
    return `${lines.join("\n")}\n`;
  }
  const csvResponse = (body: string) => () =>
    new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="psyke-verification-report-A1.csv"' } });

  it("returns counts and a 50-row preview by default, never the whole file", async () => {
    const body = csvOf(5000);
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(body) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_get_result", { order_id: "A1" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ total_rows: 5000, total_bytes: Buffer.byteLength(body), preview_rows_returned: 50, preview_truncated: true, saved_to: null, suggested_file_name: "psyke-verification-report-A1.csv" });
    expect(r.data.columns).toEqual(["phone", "telegram_id", "username"]);
    expect(r.data.preview[0]).toEqual(["14155550000", "1000", "user0"]);
    expect(r.data.preview).toHaveLength(50);
    expect(r.text.length).toBeLessThan(body.length / 10);
    expect(r.text).not.toContain("user4999");
  });

  it("honours preview_rows up to 200 and refuses more", async () => {
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(csvOf(1000)) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    expect((await call("psyke_get_result", { order_id: "A1", preview_rows: 200 })).data.preview).toHaveLength(200);
    expect((await call("psyke_get_result", { order_id: "A1", preview_rows: 3 })).data.preview).toHaveLength(3);
    const zero = await call("psyke_get_result", { order_id: "A1", preview_rows: 0 });
    expect(zero.data.preview).toHaveLength(0);
    expect(zero.data.total_rows).toBe(1000);
    const callsBefore = m.calls.length;
    const tooMany = await call("psyke_get_result", { order_id: "A1", preview_rows: 5000 });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.data?.preview).toBeUndefined();
    expect(m.calls.length).toBe(callsBefore);
  });

  it("shows every row of a small result and handles a header-only file", async () => {
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(csvOf(3)), "GET /orders/A2/result": csvResponse("phone\n") });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const small = await call("psyke_get_result", { order_id: "A1" });
    expect(small.data).toMatchObject({ total_rows: 3, preview_rows_returned: 3, preview_truncated: false, notice: "All rows are shown." });
    const headerOnly = await call("psyke_get_result", { order_id: "A2" });
    expect(headerOnly.data).toMatchObject({ total_rows: 0, columns: ["phone"], preview: [] });
  });

  it("clips very long cells so one row cannot flood the context", async () => {
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(`phone,note\n14155550000,${"x".repeat(100_000)}\n`) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_get_result", { order_id: "A1" });
    expect(r.data.total_rows).toBe(1);
    expect(r.text.length).toBeLessThan(2000);
  });

  it("writes the full file only to an explicit output_path", async () => {
    const body = csvOf(1234);
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(body) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const before = (await fs.readdir(tmp)).sort();
    await call("psyke_get_result", { order_id: "A1" });
    expect((await fs.readdir(tmp)).sort()).toEqual(before);

    const target = path.join(tmp, "result.csv");
    const r = await call("psyke_get_result", { order_id: "A1", output_path: target, preview_rows: 2 });
    expect(r.data).toMatchObject({ saved_to: target, total_rows: 1234, preview_rows_returned: 2 });
    expect(await fs.readFile(target, "utf8")).toBe(body);
    expect((await fs.readdir(tmp)).filter((f) => f.endsWith(".part"))).toEqual([]);
  });

  it("saves a multi-chunk download byte for byte, with lines split across chunks", async () => {
    const body = csvOf(3000);
    const bytes = new TextEncoder().encode(body);
    const chunked = () => {
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close();
            return;
          }
          // 1013 is prime, so chunk edges fall in the middle of lines.
          controller.enqueue(bytes.slice(offset, offset + 1013));
          offset += 1013;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/csv; charset=utf-8" } });
    };
    const m = mockFetch({ "GET /orders/A1/result": chunked });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const target = path.join(tmp, "chunked.csv");
    const r = await call("psyke_get_result", { order_id: "A1", output_path: target, preview_rows: 5 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ total_rows: 3000, total_bytes: bytes.length, preview_rows_returned: 5, saved_to: target });
    expect(r.data.preview[4]).toEqual(["14155550004", "1004", "user4"]);
    expect(Buffer.compare(await fs.readFile(target), Buffer.from(bytes))).toBe(0);
  });

  it("refuses to overwrite an existing file unless overwrite is true", async () => {
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(csvOf(5)) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const target = path.join(tmp, "keep.csv");
    await fs.writeFile(target, "precious");

    const refused = await call("psyke_get_result", { order_id: "A1", output_path: target });
    expect(refused.isError).toBe(true);
    expect(refused.data.error.code).toBe("FILE_EXISTS");
    expect(await fs.readFile(target, "utf8")).toBe("precious");
    expect(m.calls).toHaveLength(0);

    const explicitFalse = await call("psyke_get_result", { order_id: "A1", output_path: target, overwrite: false });
    expect(explicitFalse.data.error.code).toBe("FILE_EXISTS");
    expect(m.calls).toHaveLength(0);

    const replaced = await call("psyke_get_result", { order_id: "A1", output_path: target, overwrite: true });
    expect(replaced.isError).toBe(false);
    expect(await fs.readFile(target, "utf8")).toBe(csvOf(5));
  });

  it("rejects path tricks before downloading anything", async () => {
    const m = mockFetch({ "GET /orders/A1/result": csvResponse(csvOf(5)) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const realFile = path.join(tmp, "victim.csv");
    await fs.writeFile(realFile, "victim");
    const link = path.join(tmp, "link.csv");
    await fs.symlink(realFile, link);
    const dirAsFile = path.join(tmp, "dir.csv");
    await fs.mkdir(dirAsFile);

    const bad: Array<[Record<string, unknown>, string]> = [
      [{ output_path: "result.csv" }, "INVALID_PATH"],
      [{ output_path: "~/result.csv" }, "INVALID_PATH"],
      [{ output_path: `${tmp}/../escape.csv` }, "INVALID_PATH"],
      [{ output_path: `${tmp}/./x.csv` }, "INVALID_PATH"],
      [{ output_path: path.join(tmp, "x.csv\0.txt") }, "INVALID_PATH"],
      [{ output_path: path.join(tmp, "result.sh") }, "INVALID_PATH"],
      [{ output_path: path.join(tmp, ".zshrc") }, "INVALID_PATH"],
      [{ output_path: path.join(tmp, "no-such-dir", "x.csv") }, "INVALID_PATH"],
      [{ output_path: link, overwrite: true }, "INVALID_PATH"],
      [{ output_path: dirAsFile, overwrite: true }, "INVALID_PATH"],
    ];
    for (const [args, code] of bad) {
      const r = await call("psyke_get_result", { order_id: "A1", ...args });
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.data.error.code, JSON.stringify(args)).toBe(code);
    }
    expect(m.calls).toHaveLength(0);
    expect(await fs.readFile(realFile, "utf8")).toBe("victim");
  });

  it("leaves no partial file behind when the download fails", async () => {
    const m = mockFetch({ "GET /orders/A1/result": () => json({ code: "NOT_READY", message: "Result not ready (status: queued)." }, 409) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const target = path.join(tmp, "never.csv");
    const r = await call("psyke_get_result", { order_id: "A1", output_path: target });
    expect(r.data.error.code).toBe("NOT_READY");
    await expect(fs.stat(target)).rejects.toThrow();
    expect((await fs.readdir(tmp)).filter((f) => f.includes("never"))).toEqual([]);
  });

  it("rejects an order id with path characters without any request", async () => {
    const m = mockFetch({});
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_get_result", { order_id: "../balance" });
    expect(r.data.error.code).toBe("VALIDATION_ERROR");
    expect(m.calls).toHaveLength(0);
  });
});

describe("preview helpers", () => {
  it("LineCollector counts lines across arbitrary chunk boundaries", () => {
    const text = "﻿phone,id\r\n1,a\r\n\r\n2,b\n3,c";
    const bytes = new TextEncoder().encode(text);
    for (const size of [1, 2, 3, 7, 1000]) {
      const collector = new LineCollector(2);
      for (let i = 0; i < bytes.length; i += size) collector.push(bytes.subarray(i, i + size));
      collector.end();
      expect(collector.count).toBe(4);
      expect(collector.lines).toEqual(["phone,id", "1,a"]);
    }
  });

  it("parseDelimitedLine honours quotes", () => {
    expect(parseDelimitedLine('a,"b,c","d ""q"" e",', ",")).toEqual(["a", "b,c", 'd "q" e', ""]);
    expect(parseDelimitedLine("a\tb", "\t")).toEqual(["a", "b"]);
  });
});
