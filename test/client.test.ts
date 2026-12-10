import { describe, expect, it } from "vitest";

import { PsykeApiError, PsykeClient, describeKeyProblem, isValidIdempotencyKey, redactSecrets, resolveBaseUrl } from "../src/client.js";
import type { FetchLike } from "../src/client.js";
import { BASE, COUNTRIES, SERVICES, TEST_KEY, json, mockFetch, uploadedFile } from "./helpers.js";

async function caught(promise: Promise<unknown>): Promise<PsykeApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PsykeApiError);
    return error as PsykeApiError;
  }
  throw new Error("expected a rejection");
}

describe("PsykeClient requests", () => {
  it("sends the API key header to the default base URL and refuses redirects", async () => {
    const m = mockFetch({ "GET /services": () => json(SERVICES) });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const services = await client.listServices();
    expect(services).toHaveLength(2);
    expect(services[1]).toEqual({ code: "ws-registered", name: "WhatsApp registered check", platform: "whatsapp", price_per_number: 0.00001544 });
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]?.url).toBe(`${BASE}/services`);
    expect(m.calls[0]?.method).toBe("GET");
    expect(m.calls[0]?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
    expect(m.calls[0]?.redirect).toBe("error");
  });

  it("reads countries and balance", async () => {
    const m = mockFetch({
      "GET /countries": () => json(COUNTRIES),
      "GET /balance": () => json({ token_balance: "42.500000", currency: "USD" }),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    expect(await client.listCountries()).toEqual(COUNTRIES.countries);
    expect(await client.getBalance()).toEqual({ token_balance: "42.500000", currency: "USD" });
  });

  it("posts a multipart upload with Idempotency-Key", async () => {
    const m = mockFetch({
      "POST /orders": () =>
        json({ order_id: "20260702T034401344985Z", status: "queued", service_code: "tg-active", country: "US", input_count: 2000, cost: "0.800000", wallet_balance_after: "99.200000" }, 201),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const order = await client.createOrder({ serviceCode: "tg-active", country: "US", file: "14155550001\n14155550002\n", idempotencyKey: "key-123" });
    expect(order).toEqual({ order_id: "20260702T034401344985Z", status: "queued", service_code: "tg-active", country: "US", input_count: 2000, cost: "0.800000", wallet_balance_after: "99.200000" });
    const call = m.calls[0];
    expect(call?.method).toBe("POST");
    expect(call?.url).toBe(`${BASE}/orders`);
    expect(call?.headers["idempotency-key"]).toBe("key-123");
    expect(call?.headers["x-reseller-api-key"]).toBe(TEST_KEY);
    // fetch sets the multipart boundary itself: no manual content-type.
    expect(call?.headers["content-type"]).toBeUndefined();
    const form = call?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("service_code")).toBe("tg-active");
    expect(form.get("country")).toBe("US");
    const file = uploadedFile(form);
    expect(file.name).toBe("numbers.txt");
    expect(file.type).toBe("text/plain");
    expect(await file.text()).toBe("14155550001\n14155550002\n");
  });

  it("passes the replayed flag through", async () => {
    const m = mockFetch({
      "POST /orders": () =>
        json({ order_id: "A1", status: "running", service_code: "tg-active", country: "US", input_count: 2000, cost: "0.800000", wallet_balance_after: "99.200000", replayed: true }, 200),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const order = await client.createOrder({ serviceCode: "tg-active", country: "US", file: "1\n", idempotencyKey: "k" });
    expect(order.replayed).toBe(true);
  });

  it("rejects an invalid Idempotency-Key before any request", async () => {
    const m = mockFetch({});
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const error = await caught(client.createOrder({ serviceCode: "tg-active", country: "US", file: "1\n", idempotencyKey: "x".repeat(65) }));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(m.calls).toHaveLength(0);
    expect(isValidIdempotencyKey("x".repeat(64))).toBe(true);
    expect(isValidIdempotencyKey("")).toBe(false);
    expect(isValidIdempotencyKey("a\r\nX-Evil: 1")).toBe(false);
  });

  it("rejects an order id that could change the request path, before any request", async () => {
    const m = mockFetch({});
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    for (const bad of ["../balance", "a/b", "a?b=1", "", "a b"]) {
      const error = await caught(client.getOrder(bad));
      expect(error.code).toBe("VALIDATION_ERROR");
    }
    expect(m.calls).toHaveLength(0);
  });

  it("streams a result download and reports its size", async () => {
    const csv = "phone,telegram_id\n14155550001,111\n14155550002,222\n";
    const m = mockFetch({
      "GET /orders/A1/result": () =>
        new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="psyke-verification-report-A1.csv"' } }),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const chunks: Uint8Array[] = [];
    const info = await client.downloadResult("A1", (c) => {
      chunks.push(c);
    });
    expect(Buffer.concat(chunks).toString("utf8")).toBe(csv);
    expect(info).toEqual({ contentType: "text/csv; charset=utf-8", fileName: "psyke-verification-report-A1.csv", totalBytes: csv.length });
  });

  it("sanitizes the server-suggested file name", async () => {
    const m = mockFetch({
      "GET /orders/A1/result": () => new Response("phone\n", { headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="../../etc/passwd"' } }),
    });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const info = await client.downloadResult("A1", () => undefined);
    expect(info.fileName).not.toContain("/");
  });
});

describe("PsykeClient error mapping", () => {
  const cases: Array<[string, number, Record<string, unknown>, Record<string, string>, { code: string; retry?: number }]> = [
    ["400 MIN_NUMBERS", 400, { code: "MIN_NUMBERS", message: "Minimum 2000 valid numbers required (got 10)." }, {}, { code: "MIN_NUMBERS" }],
    ["400 UNKNOWN_SERVICE", 400, { code: "UNKNOWN_SERVICE", message: "Unknown service_code 'example'." }, {}, { code: "UNKNOWN_SERVICE" }],
    ["400 UNKNOWN_COUNTRY", 400, { code: "UNKNOWN_COUNTRY", message: "Unknown country 'ZZ'." }, {}, { code: "UNKNOWN_COUNTRY" }],
    ["400 FILE_TOO_LARGE", 400, { code: "FILE_TOO_LARGE", message: "file exceeds 20 MB." }, {}, { code: "FILE_TOO_LARGE" }],
    ["400 VALIDATION_ERROR", 400, { code: "VALIDATION_ERROR", message: "file is required." }, {}, { code: "VALIDATION_ERROR" }],
    ["401 missing key", 401, { code: "INVALID_API_KEY", message: "missing or invalid api key" }, {}, { code: "INVALID_API_KEY" }],
    ["401 bad key", 401, { message: "invalid api key", code: "authentication_failed", is_error: true }, { "www-authenticate": "X-Reseller-API-Key" }, { code: "authentication_failed" }],
    ["402 INSUFFICIENT_BALANCE", 402, { code: "INSUFFICIENT_BALANCE", message: "Insufficient token balance. Please top up and retry." }, {}, { code: "INSUFFICIENT_BALANCE" }],
    ["404 NOT_FOUND", 404, { code: "NOT_FOUND", message: "Order not found." }, {}, { code: "NOT_FOUND" }],
    ["409 NOT_READY", 409, { code: "NOT_READY", message: "Result not ready (status: running)." }, {}, { code: "NOT_READY" }],
    ["429 with Retry-After", 429, { message: "Request was throttled. Expected available in 12 seconds.", code: "throttled", is_error: true }, { "retry-after": "12" }, { code: "throttled", retry: 12 }],
    ["429 without the header", 429, { message: "Request was throttled. Expected available in 7 seconds.", code: "throttled", is_error: true }, {}, { code: "throttled", retry: 7 }],
    ["500 RESULT_UNAVAILABLE", 500, { code: "RESULT_UNAVAILABLE", message: "Result could not be retrieved. Contact support with this order_id." }, {}, { code: "RESULT_UNAVAILABLE" }],
    ["503 ORDER_REF_CONFLICT", 503, { code: "ORDER_REF_CONFLICT", message: "Could not allocate a unique order id. Please retry." }, {}, { code: "ORDER_REF_CONFLICT" }],
  ];

  for (const [name, status, body, headers, expected] of cases) {
    it(`maps ${name}`, async () => {
      const m = mockFetch({ "GET /orders/A1": () => json(body, status, headers) });
      const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
      const error = await caught(client.getOrder("A1"));
      expect(error.kind).toBe("http");
      expect(error.status).toBe(status);
      expect(error.code).toBe(expected.code);
      expect(error.message).toBe(body.message);
      expect(error.retryAfterSeconds).toBe(expected.retry);
    });
  }

  it("maps a non-JSON error page to an HTTP_<status> code", async () => {
    const m = mockFetch({ "GET /balance": () => new Response("<html>Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" }) });
    const error = await caught(new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch }).getBalance());
    expect(error.code).toBe("HTTP_502");
    expect(error.status).toBe(502);
    expect(error.message).toBe("Bad Gateway");
  });

  it("maps a 200 with a non-JSON body to INVALID_RESPONSE", async () => {
    const m = mockFetch({ "GET /balance": () => new Response("ok") });
    const error = await caught(new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch }).getBalance());
    expect(error.code).toBe("INVALID_RESPONSE");
  });

  it("times out a request that never answers", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: hanging, timeoutMs: 20 });
    const error = await caught(client.getBalance());
    expect(error.kind).toBe("timeout");
    expect(error.code).toBe("TIMEOUT");
  });

  it("times out a result body that stalls after the headers", async () => {
    const stalled: FetchLike = async (_url, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("phone\n"));
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { headers: { "content-type": "text/csv" } });
    };
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: stalled, downloadTimeoutMs: 30 });
    const error = await caught(client.downloadResult("A1", () => undefined));
    expect(error.kind).toBe("timeout");
  });

  it("never leaks the key through a network error message", async () => {
    const failing: FetchLike = async () => {
      throw new Error(`connect failed for header X-Reseller-API-Key: ${TEST_KEY}`);
    };
    const error = await caught(new PsykeClient({ apiKey: TEST_KEY, fetch: failing }).getBalance());
    expect(error.kind).toBe("network");
    expect(error.message).not.toContain(TEST_KEY);
    expect(error.message).toContain("[REDACTED]");
  });

  it("never leaks the key when the server echoes it in an error body", async () => {
    const m = mockFetch({ "GET /balance": () => json({ code: "authentication_failed", message: `bad key ${TEST_KEY}` }, 401) });
    const error = await caught(new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch }).getBalance());
    expect(error.message).not.toContain(TEST_KEY);
  });
});

describe("configuration guards", () => {
  it("redacts the configured key and anything key-shaped", () => {
    expect(redactSecrets(`a ${TEST_KEY} b`, TEST_KEY)).toBe("a [REDACTED] b");
    expect(redactSecrets("other rsl_live_abcdefgh12345678 here")).toBe("other [REDACTED] here");
    expect(redactSecrets("nothing secret")).toBe("nothing secret");
  });

  it("refuses malformed keys without echoing them", () => {
    expect(describeKeyProblem(TEST_KEY)).toBeNull();
    expect(describeKeyProblem("sk-something-else-entirely")).toMatch(/rsl_live_/);
    expect(describeKeyProblem("rsl_live_ab")).not.toBeNull();
    expect(describeKeyProblem(`${TEST_KEY}\r\nX-Evil: 1`)).not.toBeNull();
    try {
      new PsykeClient({ apiKey: "sk-something-else-entirely", fetch: mockFetch({}).fetch });
      throw new Error("expected a throw");
    } catch (error) {
      expect((error as PsykeApiError).code).toBe("INVALID_API_KEY_FORMAT");
      expect((error as Error).message).not.toContain("sk-something");
    }
  });

  it("reports a failing local sink as OUTPUT_WRITE_FAILED, not as a network error", async () => {
    const m = mockFetch({ "GET /orders/A1/result": () => new Response("phone\n1\n2\n", { headers: { "content-type": "text/csv" } }) });
    const client = new PsykeClient({ apiKey: TEST_KEY, fetch: m.fetch });
    const error = await caught(
      client.downloadResult("A1", () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }),
    );
    expect(error).toMatchObject({ kind: "local_io", code: "OUTPUT_WRITE_FAILED", status: 0 });
    expect(error.message).toContain("ENOSPC");
    expect(error.message).not.toMatch(/reach the PSYKE API/);
  });

  it("accepts only https base URLs (http for loopback) without credentials", () => {
    expect(resolveBaseUrl(undefined)).toBe(BASE);
    expect(resolveBaseUrl("  ")).toBe(BASE);
    expect(resolveBaseUrl("https://example.test/api/")).toBe("https://example.test/api");
    expect(resolveBaseUrl("http://127.0.0.1:8080/api")).toBe("http://127.0.0.1:8080/api");
    expect(() => resolveBaseUrl("http://example.test/api")).toThrow(/https/);
    expect(() => resolveBaseUrl("https://user:pw@example.test/api")).toThrow(/credentials/);
    expect(() => resolveBaseUrl("not a url")).toThrow(/valid URL/);
  });

  it("uses PSYKE_API_BASE_URL when given", async () => {
    const calls: string[] = [];
    const f: FetchLike = async (url) => {
      calls.push(url);
      return json({ token_balance: "1.000000", currency: "USD" });
    };
    await new PsykeClient({ apiKey: TEST_KEY, baseUrl: "http://localhost:9999/api/reseller/", fetch: f }).getBalance();
    expect(calls).toEqual(["http://localhost:9999/api/reseller/balance"]);
  });
});
