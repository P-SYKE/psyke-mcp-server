import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { FetchLike } from "../src/client.js";
import { createServer } from "../src/server.js";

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
    // Routes are matched without the query string; `url` and `path` keep it for assertions.
    const route = routes[`${method} ${path}`] ?? routes[`${method} ${path.split("?")[0]}`];
    if (!route) return json({ code: "NOT_FOUND", message: "Order not found." }, 404);
    return route(call);
  };
  return { fetch, calls, count: (key) => calls.filter((c) => `${c.method} ${c.path}` === key).length };
}

export interface Called {
  isError: boolean;
  text: string;
  data: any;
}

export interface ConnectOptions {
  key?: string;
  fetch?: FetchLike;
  baseUrl?: string;
  /** PSYKE_CREDENTIALS_FILE. Defaults to a path that does not exist, so no test ever reads the real ~/.psyke. */
  credentialsFile?: string;
  tmpDir?: string;
}

/** A path under the OS temp dir that nothing creates unless a test creates an account without naming its own file. */
export function absentCredentialsFile(): string {
  return path.join(os.tmpdir(), `psyke-mcp-test-nocreds-${process.pid}`, randomUUID(), "credentials.json");
}

/** Connects an in-memory MCP client to a server built with an injected fetch and an isolated credentials file. */
export async function connect(opts: ConnectOptions = {}) {
  const server = createServer({
    env: {
      PSYKE_API_KEY: opts.key,
      PSYKE_API_BASE_URL: opts.baseUrl,
      PSYKE_CREDENTIALS_FILE: opts.credentialsFile ?? absentCredentialsFile(),
    },
    fetch: opts.fetch,
    tmpDir: opts.tmpDir,
    version: "9.9.9",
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
