import type { FetchLike } from "../src/client.js";

export const TEST_KEY = "rsl_live_TESTONLY0000000000000000";
export const BASE = "https://api.p-syke.com/api/reseller";

export interface RecordedCall {
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: unknown;
}

export type Route = (call: RecordedCall) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** A fetch mock that records every call and answers from a "METHOD /path" route table. */
export function mockFetch(routes: Record<string, Route>): { fetch: FetchLike; calls: RecordedCall[]; count: (key: string) => number } {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const call: RecordedCall = { url, path, method, headers, body: init?.body, redirect: init?.redirect };
    calls.push(call);
    const route = routes[`${method} ${path}`];
    if (!route) return json({ code: "NOT_FOUND", message: "Order not found." }, 404);
    return route(call);
  };
  return { fetch, calls, count: (key) => calls.filter((c) => `${c.method} ${c.path}` === key).length };
}

export const SERVICES = {
  services: [
    { code: "tg-active", name: "Telegram active + registered", platform: "telegram", price_per_number: 0.0004 },
    { code: "ws-registered", name: "WhatsApp registered check", platform: "whatsapp", price_per_number: 1.544e-5 },
  ],
};

export const COUNTRIES = {
  countries: [
    { code: "KR", name: "Korea", area_code: "82" },
    { code: "US", name: "United States of America", area_code: "1" },
    { code: "TP", name: "East Timor", area_code: "670" },
  ],
};

/** `n` distinct, valid US numbers in national format. */
export function usNumbers(n: number, start = 0): string[] {
  return Array.from({ length: n }, (_, i) => `415555${String(start + i).padStart(4, "0")}`);
}

export interface UploadedFile {
  name: string;
  type: string;
  text(): Promise<string>;
}

/** The file part of a recorded multipart body. */
export function uploadedFile(body: unknown): UploadedFile {
  return (body as FormData).get("file") as unknown as UploadedFile;
}
