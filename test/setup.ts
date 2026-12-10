import { beforeEach, vi } from "vitest";

// No test may reach the network. Every HTTP call must go through an injected mock;
// anything that falls through to the global fetch fails loudly.
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Unmocked network call: tests must inject fetch.");
  });
  delete process.env.PSYKE_API_KEY;
  delete process.env.PSYKE_API_BASE_URL;
});
