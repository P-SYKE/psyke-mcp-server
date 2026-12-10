import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FALLBACK_SERVICES } from "../src/catalog.js";
import { LineCollector, MAX_PREVIEW_TOTAL_CHARS, createServer, deriveIdempotencyKey, parseDelimitedLine, readNumberListFile, sniffDelimiter } from "../src/server.js";
import { COUNTRIES, SERVICES, TEST_KEY, connect, json, mockFetch, uploadedFile, usNumbers } from "./helpers.js";
import type { Route } from "./helpers.js";

const DERIVED_KEY = /^pmcp1-[0-9a-f]{56}$/;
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
  it("registers exactly the thirteen tools with truthful annotations", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(
      [
        "psyke_create_account",
        "psyke_create_topup",
        "psyke_estimate_cost",
        "psyke_format_e164",
        "psyke_get_balance",
        "psyke_get_order",
        "psyke_get_result",
        "psyke_get_topup",
        "psyke_link_web_account",
        "psyke_list_countries",
        "psyke_list_services",
        "psyke_submit_verification",
        "psyke_topup_quote",
      ],
    );
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(40);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.annotations).toBeDefined();
    }
    expect(byName.psyke_format_e164?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    for (const name of ["psyke_estimate_cost", "psyke_list_services", "psyke_list_countries", "psyke_get_balance", "psyke_get_order", "psyke_topup_quote", "psyke_get_topup"]) {
      expect(byName[name]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    }
    // Creating an account or an invoice is not read-only and not idempotent: a repeat creates another one.
    for (const name of ["psyke_create_account", "psyke_create_topup"]) {
      expect(byName[name]?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, openWorldHint: true });
      const schema = byName[name]?.inputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
      expect(schema.properties.confirm_create?.type).toBe("boolean");
      expect(schema.required ?? []).not.toContain("confirm_create");
    }
    expect(byName.psyke_link_web_account?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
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
    ["psyke_topup_quote", { pay_currency: "usdttrc20" }],
    ["psyke_create_topup", { usd_amount: 20, pay_currency: "usdttrc20", confirm_create: true }],
    ["psyke_get_topup", { topup_id: "5077125051" }],
    ["psyke_link_web_account", {}],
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
      // The instant start is offered first; the website and the env variable stay as the alternative.
      expect(r.data.error.instant_start).toBe("psyke_create_account");
      const message: string = r.data.error.message;
      expect(message.indexOf("psyke_create_account")).toBeGreaterThan(-1);
      expect(message.indexOf("psyke_create_account")).toBeLessThan(message.indexOf("https://p-syke.com/numbercheck/"));
      expect(message.indexOf("psyke_create_account")).toBeLessThan(message.indexOf("PSYKE_API_KEY"));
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
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
      const args: Record<string, unknown> = { ...base, numbers: usNumbers(2000) };
      if (confirm !== undefined) args.confirm_charge = confirm;
      const r = await call("psyke_submit_verification", args);
      expect(r.isError).toBe(false);
      expect(r.data).toMatchObject({ dry_run: true, charged: false, order_created: false });
      expect(r.data.idempotency_key).toMatch(DERIVED_KEY);
      expect(r.data.estimate).toMatchObject({ count: 2000, price_per_number_usd: 0.0004, estimated_cost_usd: "0.800000" });
      expect(r.data.wallet).toMatchObject({ token_balance: "100.000000", covers_estimate: true });
      expect(r.data.next_step).toContain("confirm_charge: true");
      expect(r.data.next_step).toContain(r.data.idempotency_key);
      expect(r.data.next_step).toContain("max_cost_usd: 0.8");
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

  it("posts once with confirm_charge: true, uploading cleaned digits under the derived Idempotency-Key", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = [...usNumbers(2000), "4155550000", "garbage"];
    const r = await call("psyke_submit_verification", { ...base, country: "us", numbers, confirm_charge: true });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ dry_run: false, charged: true, replayed: false, order: ORDER_OK });
    expect(r.data.local_counts).toMatchObject({ source: "numbers", submitted: 2002, valid_unique: 2000, duplicates_removed: 1, invalid: 1, rejected_by_country_rules: 0 });
    expect(r.data.next_step).toContain(ORDER_OK.order_id);
    expect(m.count("POST /orders")).toBe(1);
    const post = m.calls.find((c) => c.method === "POST");
    const form = post?.body as FormData;
    const uploaded = await uploadedFile(form).text();
    expect(r.data.idempotency_key).toBe(deriveIdempotencyKey("tg-active", "US", uploaded));
    expect(post?.headers["idempotency-key"]).toBe(r.data.idempotency_key);
    expect(post?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
    expect(form.get("service_code")).toBe("tg-active");
    expect(form.get("country")).toBe("US");
    const lines: string[] = uploaded.trim().split("\n");
    expect(lines).toHaveLength(2000);
    expect(lines[0]).toBe("14155550000");
    expect(lines.every((l) => /^1415555\d{4}$/.test(l))).toBe(true);
    // A confirmed call goes straight to the POST: the API replays or validates by itself.
    expect(m.calls).toHaveLength(1);
  });
  it("identical confirmed calls without a key can never send two different keys", async () => {
    const m = mockFetch(apiRoutes());
    const numbers = usNumbers(2000);
    // Two separate server processes, as after a client restart: the key does not depend on process state.
    const first = await connect({ key: TEST_KEY, fetch: m.fetch });
    const second = await connect({ key: TEST_KEY, fetch: m.fetch });
    const a = await first.call("psyke_submit_verification", { ...base, numbers, confirm_charge: true });
    const b = await first.call("psyke_submit_verification", { ...base, numbers, confirm_charge: true });
    const c = await second.call("psyke_submit_verification", { ...base, numbers: [...numbers].map((n) => ` +1 ${n} `), confirm_charge: true });
    const dry = await second.call("psyke_submit_verification", { ...base, numbers });
    const sent = m.calls.filter((x) => x.method === "POST").map((x) => x.headers["idempotency-key"]);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
    expect(sent[0]).toMatch(DERIVED_KEY);
    expect([a, b, c, dry].map((r) => r.data.idempotency_key)).toEqual([sent[0], sent[0], sent[0], sent[0]]);
  });

  it("derives different keys for a different list, service or country, and uses a caller key as given", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = usNumbers(2000);
    const keyOf = async (args: Record<string, unknown>) => (await call("psyke_submit_verification", args)).data.idempotency_key as string;
    const keys = [
      await keyOf({ ...base, numbers }),
      await keyOf({ ...base, numbers: usNumbers(2000, 1) }),
      await keyOf({ ...base, service_code: "ws-registered", numbers }),
      await keyOf({ service_code: "tg-active", country: "TP", numbers: numbers.map((n) => `+1${n}`) }),
    ];
    expect(new Set(keys).size).toBe(4);
    const own = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true, idempotency_key: "caller-key" });
    expect(own.data.idempotency_key).toBe("caller-key");
    expect(m.calls.filter((x) => x.method === "POST").map((x) => x.headers["idempotency-key"])).toEqual(["caller-key"]);
  });
  it("refuses a dry-run key when the confirmed request is not the one it was issued for", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const dry = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000) });
    const key = dry.data.idempotency_key as string;
    const variants: Array<Record<string, unknown>> = [
      { ...base, numbers: usNumbers(5000) },
      { ...base, service_code: "ws-registered", numbers: usNumbers(2000) },
    ];
    for (const args of variants) {
      const r = await call("psyke_submit_verification", { ...args, confirm_charge: true, idempotency_key: key });
      expect(r.isError).toBe(true);
      expect(r.data.error.code).toBe("IDEMPOTENCY_KEY_MISMATCH");
      expect(r.data.charged_by_this_call).toBe(false);
    }
    expect(m.count("POST /orders")).toBe(0);
    // In a dry run a stale key is replaced, with a warning, instead of being echoed.
    const again = await call("psyke_submit_verification", { ...base, numbers: usNumbers(5000), idempotency_key: key });
    expect(again.data.idempotency_key).not.toBe(key);
    expect(again.data.warnings.join(" ")).toMatch(/belongs to a different/);
    // The matching request is accepted.
    const ok = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, idempotency_key: key });
    expect(ok.data.charged).toBe(true);
    expect(m.count("POST /orders")).toBe(1);
  });

  it("holds a confirmed call to max_cost_usd", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const over = await call("psyke_submit_verification", { ...base, numbers: usNumbers(3000), confirm_charge: true, max_cost_usd: 0.8 });
    expect(over.isError).toBe(true);
    expect(over.data.error.code).toBe("COST_ABOVE_MAX");
    expect(over.data.error.message).toContain("1.200000");
    expect(m.count("POST /orders")).toBe(0);
    const within = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, max_cost_usd: 0.8 });
    expect(within.data.charged).toBe(true);
    expect(m.count("POST /orders")).toBe(1);
    // The value a dry run suggests always passes its own check, also when the product is not a round number.
    for (const count of [2001, 2003, 2999]) {
      const dry = await call("psyke_submit_verification", { ...base, service_code: "ws-registered", numbers: usNumbers(count) });
      const suggested = Number(/max_cost_usd: ([0-9]+(?:\.[0-9]+)?)/.exec(dry.data.next_step)?.[1]);
      expect(suggested).toBe(Number(dry.data.estimate.estimated_cost_usd));
      const go = await call("psyke_submit_verification", { ...base, service_code: "ws-registered", numbers: usNumbers(count), confirm_charge: true, idempotency_key: dry.data.idempotency_key, max_cost_usd: suggested });
      expect(go.isError, `count ${count}`).toBe(false);
    }
    // The server billed more than the ceiling (it counted more numbers): said plainly.
    const m2 = mockFetch(apiRoutes({ "POST /orders": () => json({ ...ORDER_OK, input_count: 4000, cost: "1.600000" }, 201) }));
    const second = await connect({ key: TEST_KEY, fetch: m2.fetch });
    const billed = await second.call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, max_cost_usd: 0.8 });
    expect(billed.data.warnings.join(" ")).toMatch(/billed 4000 numbers; the local count was 2000/);
    expect(billed.data.warnings.join(" ")).toMatch(/above max_cost_usd/);
  });
  it("reports a replay prominently and flags a mismatch with the request", async () => {
    const m = mockFetch(apiRoutes({ "POST /orders": () => json({ ...ORDER_OK, status: "running", service_code: "ws-registered", input_count: 2500, replayed: true }, 200) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, idempotency_key: "caller-key" });
    expect(r.data).toMatchObject({ charged: false, replayed: true });
    expect(r.data.warnings[0]).toMatch(/^REPLAYED/);
    expect(r.data.warnings.join(" ")).toMatch(/original order differs/);
    expect(r.data.warnings.join(" ")).toMatch(/original order has 2500 numbers; this request has 2000/);
    expect(r.data.next_step).toContain("Poll psyke_get_order");
    expect(m.count("POST /orders")).toBe(1);
  });

  it("does not present the replay of a failed, refunded order as a running submission", async () => {
    const m = mockFetch(apiRoutes({ "POST /orders": () => json({ ...ORDER_OK, status: "failed", replayed: true }, 200) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
    expect(r.data).toMatchObject({ charged: false, replayed: true });
    expect(r.data.warnings.join(" ")).toMatch(/FAILED and was refunded/);
    expect(r.data.warnings.join(" ")).toMatch(/new idempotency_key/);
    expect(r.data.next_step).not.toContain("Poll psyke_get_order");
    expect(r.data.next_step).toMatch(/failed and was refunded/);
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
      // A confirmed call that stops early speaks for itself only; it never says "charged: false" about the key.
      expect(r.data.charged).toBeUndefined();
      expect(r.data.charged_by_this_call).toBe(false);
      expect(r.data.earlier_attempt_with_this_key).toBe("not_checked");
    }
    expect(m.calls).toHaveLength(0);
    const dry = await call("psyke_submit_verification", { ...base, numbers: usNumbers(10) });
    expect(dry.data).toMatchObject({ charged: false, order_created: false });
    expect(dry.data.error.code).toBe("MIN_NUMBERS");
  });

  it("rejects an idempotency_key longer than 64 characters without any request", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true, idempotency_key: "k".repeat(65) });
    expect(r.isError).toBe(true);
    expect(m.calls).toHaveLength(0);
  });

  it("checks service and country against the live catalog in the dry run", async () => {
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = usNumbers(2000);
    const service = await call("psyke_submit_verification", { service_code: "no-such-service", country: "US", numbers });
    expect(service.data.error.code).toBe("UNKNOWN_SERVICE");
    expect(service.data.error.message).toContain("tg-active");
    expect(service.data.charged).toBe(false);
    const country = await call("psyke_submit_verification", { service_code: "tg-active", country: "ZZ", numbers: numbers.map((n) => `+1${n}`) });
    expect(country.data.error.code).toBe("UNKNOWN_COUNTRY");
    expect(m.count("POST /orders")).toBe(0);
  });

  it("lets the API reject an unknown service on a confirmed call, as not charged", async () => {
    const m = mockFetch(apiRoutes({ "POST /orders": () => json({ code: "UNKNOWN_SERVICE", message: "Unknown service_code 'no-such-service'." }, 400) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { service_code: "no-such-service", country: "US", numbers: usNumbers(2000), confirm_charge: true });
    expect(r.data.error).toMatchObject({ code: "UNKNOWN_SERVICE", http_status: 400 });
    expect(r.data.charged).toBe(false);
    expect(m.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /orders"]);
  });
  it("does not post when the dry-run catalog check fails", async () => {
    const m = mockFetch(apiRoutes({ "GET /services": () => json({ message: "invalid api key", code: "authentication_failed", is_error: true }, 401) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000) });
    expect(r.data.error.code).toBe("authentication_failed");
    expect(r.data.charged).toBe(false);
    expect(m.count("POST /orders")).toBe(0);
  });

  it("a retry after an unknown charge reaches the POST even when the catalog is unreachable", async () => {
    let posts = 0;
    const down: Route = () => Promise.reject(new TypeError("fetch failed"));
    const m = mockFetch(
      apiRoutes({
        "GET /services": down,
        "GET /countries": down,
        "POST /orders": () => {
          posts += 1;
          return posts === 1 ? Promise.reject(new TypeError("socket hang up")) : json({ ...ORDER_OK, replayed: true }, 200);
        },
      }),
    );
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const args = { ...base, numbers: usNumbers(2000), confirm_charge: true };
    const first = await call("psyke_submit_verification", args);
    expect(first.data.charged).toBe("unknown");
    const key = first.data.idempotency_key as string;
    expect(first.data.next_step).toContain(key);
    // Blind retry, as after a client-side timeout: no key passed, the catalog still down.
    const retry = await call("psyke_submit_verification", args);
    expect(retry.isError).toBe(false);
    expect(retry.data).toMatchObject({ charged: false, replayed: true, idempotency_key: key });
    expect(m.calls.filter((c) => c.method === "POST").map((c) => c.headers["idempotency-key"])).toEqual([key, key]);
    expect(m.count("GET /services")).toBe(0);
  });

  it("never says 'charged: false' when a confirmed call stops before its POST", async () => {
    const m = mockFetch(apiRoutes({ "GET /services": () => json({ message: "Request was throttled.", code: "throttled", is_error: true }, 429, { "retry-after": "7" }) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const numbers = usNumbers(2000);
    const key = deriveIdempotencyKey("tg-active", "US", `${numbers.map((n) => `1${n}`).join("\n")}\n`);
    // The price check asked for with max_cost_usd cannot run.
    const throttled = await call("psyke_submit_verification", { ...base, numbers, confirm_charge: true, idempotency_key: key, max_cost_usd: 0.8 });
    expect(throttled.isError).toBe(true);
    expect(throttled.data.error).toMatchObject({ code: "throttled", retry_after_seconds: 7 });
    // The list shrank below the minimum since the first attempt.
    const shrunk = await call("psyke_submit_verification", { ...base, numbers: usNumbers(10), confirm_charge: true, idempotency_key: "my-own-key" });
    expect(shrunk.data.error.code).toBe("MIN_NUMBERS");
    for (const [r, k] of [[throttled, key], [shrunk, "my-own-key"]] as const) {
      expect(r.data.charged).toBeUndefined();
      expect(r.data.order_created).toBeUndefined();
      expect(r.data).toMatchObject({ charged_by_this_call: false, order_created_by_this_call: false, earlier_attempt_with_this_key: "not_checked", idempotency_key: k });
      expect(r.data.next_step).toMatch(/same idempotency_key/);
      expect(r.text).not.toMatch(/nothing was charged/i);
    }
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
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
      const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code, http_status: status, message });
      expect(r.data.charged).toBe(false);
      expect(r.data.idempotency_key).toMatch(DERIVED_KEY);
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
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
    expect(r.isError).toBe(true);
    expect(r.data.error.code).toBe("TIMEOUT");
    expect(r.data.charged).toBe("unknown");
    expect(r.data.idempotency_key).toMatch(DERIVED_KEY);
    expect(r.data.next_step).toContain(r.data.idempotency_key);
    expect(m.count("POST /orders")).toBe(1);
  });

  it("does not claim 'not charged' for an error page that did not come from the API", async () => {
    for (const status of [408, 502]) {
      const m = mockFetch(apiRoutes({ "POST /orders": () => new Response("<html>proxy error</html>", { status, headers: { "content-type": "text/html" } }) }));
      const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
      const r = await call("psyke_submit_verification", { ...base, numbers: usNumbers(2000), confirm_charge: true });
      expect(r.isError).toBe(true);
      expect(r.data.error).toMatchObject({ code: `HTTP_${status}`, http_status: status });
      expect(r.data.charged).toBe("unknown");
      expect(r.data.next_step).toContain(r.data.idempotency_key);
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
    const r = await call("psyke_submit_verification", { service_code: "tg-active", country: "TP", numbers: usNumbers(2000).map((n) => `+1${n}`) });
    expect(r.data.dry_run).toBe(true);
    expect(r.data.warnings.join(" ")).toMatch(/2000 of 2000 numbers do not start with calling code 670/);
  });

  it("counts numbers by the API's KR, RU and US rules, so the estimate matches what will be billed", async () => {
    const m = mockFetch(apiRoutes({ "GET /countries": () => json({ countries: [...COUNTRIES.countries, { code: "RU", name: "Russia", area_code: "7" }] }) }));
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const krMobiles = Array.from({ length: 2000 }, (_, i) => `010-2345-${String(i).padStart(4, "0")}`);
    const krLandlines = Array.from({ length: 800 }, (_, i) => `02-312-${String(i).padStart(4, "0")}`);
    // Landlines only: valid Korean numbers, but the API takes KR mobiles only. No "2000 numbers, 0.80 USD" dry run.
    const landlines = await call("psyke_submit_verification", { service_code: "tg-active", country: "KR", numbers: Array.from({ length: 2000 }, (_, i) => `02-312-${String(i).padStart(4, "0")}`) });
    expect(landlines.isError).toBe(true);
    expect(landlines.data.error.code).toBe("MIN_NUMBERS");
    expect(landlines.data.error.message).toContain("got 0");
    // Mixed list: only the mobiles are counted, priced and uploaded.
    const mixed = await call("psyke_submit_verification", { service_code: "tg-active", country: "KR", numbers: [...krMobiles, ...krLandlines] });
    expect(mixed.data.local_counts).toMatchObject({ submitted: 2800, valid_unique: 2000, rejected_by_country_rules: 800 });
    expect(mixed.data.estimate).toMatchObject({ count: 2000, estimated_cost_usd: "0.800000" });
    expect(mixed.data.warnings.join(" ")).toMatch(/800 valid numbers do not match the rule the API applies to KR orders/);
    const confirmed = await call("psyke_submit_verification", { service_code: "tg-active", country: "KR", numbers: [...krMobiles, ...krLandlines], confirm_charge: true });
    const lines = (await uploadedFile(m.calls.find((c) => c.method === "POST")?.body).text()).trim().split("\n");
    expect(confirmed.isError).toBe(false);
    expect(lines).toHaveLength(2000);
    expect(lines.every((l) => /^8210\d{8}$/.test(l))).toBe(true);

    // File path: the same rules, including the server's rewrites (010 -> 8210, 89 -> 79, 10 digits -> 1 + 10).
    const kr = path.join(tmp, "kr.txt");
    await fs.writeFile(kr, ["01023450000", "821023450000", "82-010-2345-0000", "0231200000", "01023450001"].join("\n"));
    expect(await readNumberListFile(kr, "KR")).toMatchObject({ nonEmptyLines: 5, digitStrings: ["821023450000", "821023450001"], duplicates: 2, tooShort: 0, rejectedByCountryRules: 1 });
    const ru = path.join(tmp, "ru.txt");
    await fs.writeFile(ru, ["89161234567", "9161234567", "79161234567", "74951234567", "79161234568"].join("\n"));
    expect(await readNumberListFile(ru, "RU")).toMatchObject({ digitStrings: ["79161234567", "79161234568"], duplicates: 2, rejectedByCountryRules: 1 });
    const us = path.join(tmp, "us.txt");
    await fs.writeFile(us, ["4155550001", "14155550001", "441632960001", "12345678", "14155550002"].join("\n"));
    expect(await readNumberListFile(us, "US")).toMatchObject({ digitStrings: ["14155550001", "14155550002"], duplicates: 1, tooShort: 1, rejectedByCountryRules: 1 });
    expect(await readNumberListFile(us, "GB")).toMatchObject({ digitStrings: ["4155550001", "14155550001", "441632960001", "14155550002"], tooShort: 1, rejectedByCountryRules: 0 });

    const mixedFile = path.join(tmp, "kr-mixed.txt");
    await fs.writeFile(mixedFile, [...krMobiles, ...krLandlines].join("\n"));
    const fileDry = await call("psyke_submit_verification", { service_code: "tg-active", country: "KR", input_file_path: mixedFile });
    expect(fileDry.data.local_counts).toMatchObject({ non_empty_lines: 2800, valid_unique: 2000, rejected_by_country_rules: 800 });
    expect(fileDry.data.estimate.count).toBe(2000);
    expect(fileDry.data.warnings.join(" ")).toMatch(/800 lines do not match the rule the API applies to KR orders/);
  });

  it("splits a number-list file on the same line breaks as the server", async () => {
    const LS = String.fromCharCode(0x2028);
    const PS = String.fromCharCode(0x2029);
    const NEL = String.fromCharCode(0x85);
    // Each of these separates two numbers for Python's splitlines(); none may hide a second number inside one "line".
    for (const sep of ["\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", NEL, LS, PS]) {
      const file = path.join(tmp, `sep-${sep.charCodeAt(0)}-${sep.length}.txt`);
      await fs.writeFile(file, `14155550000${sep}14155560000\n14155550001${sep}14155560001`);
      const parsed = await readNumberListFile(file, "US");
      expect(parsed.nonEmptyLines, `separator U+${sep.charCodeAt(0).toString(16)}`).toBe(4);
      expect(parsed.digitStrings).toEqual(["14155550000", "14155560000", "14155550001", "14155560001"]);
    }
    // A CR-only export of 2000 numbers is a valid list: 2000 lines locally, as on the server.
    const crOnly = path.join(tmp, "cr-only.txt");
    await fs.writeFile(crOnly, usNumbers(2000).map((n) => `1${n}`).join("\r"));
    const m = mockFetch(apiRoutes());
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const dry = await call("psyke_submit_verification", { ...base, input_file_path: crOnly });
    expect(dry.data.local_counts).toMatchObject({ non_empty_lines: 2000, valid_unique: 2000 });
    // 2000 "\n" lines that each hide a second number behind U+2028: counted and priced as 4000, not 2000.
    const hidden = path.join(tmp, "hidden.txt");
    await fs.writeFile(hidden, usNumbers(2000).map((n, i) => `1${n}${LS}1416555${String(i).padStart(4, "0")}`).join("\n"));
    const hiddenDry = await call("psyke_submit_verification", { ...base, input_file_path: hidden });
    expect(hiddenDry.data.local_counts).toMatchObject({ non_empty_lines: 4000, valid_unique: 4000 });
    expect(hiddenDry.data.estimate).toMatchObject({ count: 4000, estimated_cost_usd: "1.600000" });
    // Whitespace the server does not split on cannot glue two numbers into one accepted line either.
    const glued = path.join(tmp, "glued.txt");
    await fs.writeFile(glued, `14155550000${String.fromCharCode(0xa0)}14155560000\n`);
    await expect(readNumberListFile(glued, "US")).rejects.toMatchObject({ code: "NOT_A_NUMBER_LIST" });
    const tooLong = path.join(tmp, "too-long.txt");
    await fs.writeFile(tooLong, "14155550000 14155560000\n");
    await expect(readNumberListFile(tooLong, "US")).rejects.toMatchObject({ code: "NOT_A_NUMBER_LIST" });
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

  it("counts and previews rows with quoted line breaks correctly", async () => {
    const body = 'phone,status,note\n1415,ok,"line1\nline2, still note"\n1416,ok,plain\n';
    const m = mockFetch({ "GET /orders/A1/result": () => new Response(body, { headers: { "content-type": "text/csv" } }) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const r = await call("psyke_get_result", { order_id: "A1" });
    expect(r.data.total_rows).toBe(2);
    expect(r.data.columns).toEqual(["phone", "status", "note"]);
    expect(r.data.preview).toEqual([["1415", "ok", "line1\nline2, still note"], ["1416", "ok", "plain"]]);
  });

  it("takes the delimiter from the data, not from Content-Type", async () => {
    const m = mockFetch({
      "GET /orders/A1/result": () => new Response("phone,id\n14155550001,123\n", { headers: { "content-type": "text/tab-separated-values" } }),
      "GET /orders/A2/result": () => new Response("phone\tid\n14155550001\t123\n", { headers: { "content-type": "text/plain" } }),
    });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    for (const id of ["A1", "A2"]) {
      const r = await call("psyke_get_result", { order_id: id });
      expect(r.data.columns).toEqual(["phone", "id"]);
      expect(r.data.preview).toEqual([["14155550001", "123"]]);
    }
  });

  it("caps the whole preview by size and prints one row per line", async () => {
    const wide = Array.from({ length: 19 }, () => "x".repeat(200)).join(",");
    const body = `${Array.from({ length: 19 }, (_, i) => `c${i}`).join(",")}\n${Array.from({ length: 300 }, () => wide).join("\n")}\n`;
    const m = mockFetch({ "GET /orders/A1/result": () => new Response(body, { headers: { "content-type": "text/csv" } }) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    for (const rows of [undefined, 200]) {
      const r = await call("psyke_get_result", { order_id: "A1", ...(rows ? { preview_rows: rows } : {}) });
      expect(r.text.length).toBeLessThan(MAX_PREVIEW_TOTAL_CHARS + 3000);
      expect(r.data.total_rows).toBe(300);
      expect(r.data.preview_rows_returned).toBe(r.data.preview.length);
      expect(r.data.preview.length).toBeGreaterThan(0);
      expect(r.data.preview.length).toBeLessThan(50);
      expect(r.data.preview_truncated).toBe(true);
      expect(r.data.notice).toMatch(/cut at about 40000 characters/);
      // One line per row, not one line per cell.
      expect(r.text.split("\n").length).toBeLessThan(120);
    }
    // A narrow result still shows all requested rows.
    const narrow = mockFetch({ "GET /orders/A1/result": () => new Response(`phone,ok\n${Array.from({ length: 300 }, (_, i) => `1415555${String(i).padStart(4, "0")},1`).join("\n")}\n`, { headers: { "content-type": "text/csv" } }) });
    const second = await connect({ key: TEST_KEY, fetch: narrow.fetch });
    const all = await second.call("psyke_get_result", { order_id: "A1", preview_rows: 200 });
    expect(all.data.preview).toHaveLength(200);
    expect(all.data.notice).not.toMatch(/cut at/);
  });

  it("tells a completed order without a result apart from one that is still running", async () => {
    const m = mockFetch({
      "GET /orders/A1/result": () => json({ code: "NOT_READY", message: "Result not available." }, 409),
      "GET /orders/A2/result": () => json({ code: "NOT_READY", message: "Result not ready (status: queued)." }, 409),
    });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    const gone = await call("psyke_get_result", { order_id: "A1" });
    expect(gone.data.error).toMatchObject({ code: "NOT_READY", http_status: 409 });
    expect(gone.data.error.hint).toMatch(/will not help/);
    expect(gone.data.error.hint).not.toMatch(/Poll psyke_get_order/);
    const running = await call("psyke_get_result", { order_id: "A2" });
    expect(running.data.error.hint).toMatch(/Poll psyke_get_order/);
  });

  it("reports an unwritable output directory as such, without leaking the temp path", async () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    const dir = path.join(tmp, "readonly");
    await fs.mkdir(dir);
    await fs.chmod(dir, 0o500);
    const m = mockFetch({ "GET /orders/A1/result": () => new Response("phone\n1\n", { headers: { "content-type": "text/csv" } }) });
    const { call } = await connect({ key: TEST_KEY, fetch: m.fetch });
    try {
      const r = await call("psyke_get_result", { order_id: "A1", output_path: path.join(dir, "x.csv") });
      expect(r.isError).toBe(true);
      expect(r.data.error.code).toBe("OUTPUT_NOT_WRITABLE");
      expect(r.data.error.message).toMatch(/EACCES|EPERM/);
      expect(r.text).not.toContain(".part");
      expect(m.calls).toHaveLength(0);
    } finally {
      await fs.chmod(dir, 0o700);
    }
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

  it("LineCollector keeps a quoted cell with line breaks in one record, across chunk boundaries", () => {
    const text = 'phone,signature\r\n1415,"hello\nworld"\r\n1416,ok\r\n1417,"a ""q""\r\n\r\nb, c",x\n';
    const bytes = new TextEncoder().encode(text);
    for (const size of [1, 2, 5, 1000]) {
      const collector = new LineCollector(10);
      for (let i = 0; i < bytes.length; i += size) collector.push(bytes.subarray(i, i + size));
      collector.end();
      expect(collector.count).toBe(4);
      expect(collector.malformedQuotes).toBe(false);
      expect(collector.lines.map((l) => parseDelimitedLine(l, ","))).toEqual([
        ["phone", "signature"],
        ["1415", "hello\nworld"],
        ["1416", "ok"],
        ["1417", 'a "q"\r\n\r\nb, c', "x"],
      ]);
    }
  });

  it("LineCollector falls back to physical lines when a quote never closes", () => {
    const collector = new LineCollector(3);
    collector.push(new TextEncoder().encode(`h\n1,"open\n${"x".repeat(200_000)}\n2\n3\n`));
    collector.end();
    expect(collector.malformedQuotes).toBe(true);
    expect(collector.count).toBe(4);
  });

  it("sniffDelimiter reads the header line and uses Content-Type only as a tie-breaker", () => {
    expect(sniffDelimiter("phone,id", "text/tab-separated-values")).toBe(",");
    expect(sniffDelimiter("phone\tid", "text/plain")).toBe("\t");
    expect(sniffDelimiter("phone", "text/tab-separated-values; charset=utf-8")).toBe("\t");
    expect(sniffDelimiter("phone", "text/csv")).toBe(",");
  });

  it("parseDelimitedLine honours quotes", () => {
    expect(parseDelimitedLine('a,"b,c","d ""q"" e",', ",")).toEqual(["a", "b,c", 'd "q" e', ""]);
    expect(parseDelimitedLine("a\tb", "\t")).toEqual(["a", "b"]);
  });
});
