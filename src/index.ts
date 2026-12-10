#!/usr/bin/env node
/**
 * CLI entry point: serves the MCP tools over stdio.
 *
 * stdout carries JSON-RPC only. Everything else (startup line, errors) goes to
 * stderr, and the API key is redacted from all of it.
 */
import { lstatSync, readFileSync } from "node:fs";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { redactSecrets } from "./client.js";
import { resolveCredentialsPath } from "./credentials.js";
import { SERVER_NAME, createServer } from "./server.js";

function logError(message: string): void {
  process.stderr.write(`${redactSecrets(message, process.env.PSYKE_API_KEY?.trim() || undefined)}\n`);
}

// Nothing may reach stdout except protocol messages, not even from a dependency.
const toStderr = (...args: unknown[]): void => logError(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.warn = toStderr;
console.error = toStderr;

/** One word for the startup line. The credentials file is only looked at, never opened, here. */
function describeKeySource(): string {
  if (process.env.PSYKE_API_KEY?.trim()) return "configured from PSYKE_API_KEY";
  try {
    lstatSync(resolveCredentialsPath(process.env));
    return "credentials file present";
  } catch {
    return "not set: keyless tools only until psyke_create_account is used";
  }
}

function readVersion(): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    if (typeof pkg === "object" && pkg !== null && typeof (pkg as { version?: unknown }).version === "string") {
      return (pkg as { version: string }).version;
    }
  } catch {
    // Fall through to the placeholder below.
  }
  return "0.0.0";
}

async function main(): Promise<void> {
  const version = readVersion();
  const args = process.argv.slice(2);
  const flag = args[0];
  if (args.length === 1 && (flag === "--version" || flag === "-v")) {
    logError(`${SERVER_NAME} ${version}`);
    return;
  }
  if (args.length === 1 && (flag === "--help" || flag === "-h")) {
    logError(
      [
        `${SERVER_NAME} ${version}`,
        "MCP server for PSYKE Number Intelligence (stdio transport).",
        "",
        "Usage: psyke-mcp-server [--version | --help]",
        "The server takes no other arguments and always serves MCP over stdio.",
        "",
        "Environment:",
        "  PSYKE_API_KEY           optional; API key for the tools that call the PSYKE API",
        "  PSYKE_CREDENTIALS_FILE  optional; where psyke_create_account saves its key",
        "                          (default ~/.psyke/credentials.json; PSYKE_API_KEY wins when both exist)",
        "  PSYKE_API_BASE_URL      optional; defaults to https://api.p-syke.com/api/reseller",
        "",
        "Docs: https://p-syke.com/docs",
      ].join("\n"),
    );
    return;
  }
  if (args.length > 0) {
    // Never start a server the user did not ask for: an unknown flag is an error.
    logError(
      args.includes("--http")
        ? `${SERVER_NAME}: HTTP transport is not available in ${version}; this version serves stdio only. Run it without arguments.`
        : `${SERVER_NAME}: unrecognized argument "${String(args.length > 1 && /^(--version|-v|--help|-h)$/.test(String(flag)) ? args[1] : flag).slice(0, 40)}". Run it without arguments (stdio), or with --help.`,
    );
    process.exitCode = 2;
    return;
  }

  const server = createServer({ version });
  await server.connect(new StdioServerTransport());
  logError(`${SERVER_NAME} ${version} ready on stdio (API key ${describeKeySource()}).`);
}

process.on("uncaughtException", (error) => {
  logError(`${SERVER_NAME}: uncaught error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logError(`${SERVER_NAME}: unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

main().catch((error: unknown) => {
  logError(`${SERVER_NAME}: failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
