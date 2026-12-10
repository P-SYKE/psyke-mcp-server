import * as os from "node:os";
import * as path from "node:path";

import { beforeEach, vi } from "vitest";

// No test may touch the real ~/.psyke. Tests name their own credentials file; if one ever forgot to,
// the default would resolve under this directory, which does not exist.
const FAKE_HOME = path.join(os.tmpdir(), `psyke-mcp-test-home-${process.pid}`);

// No test may reach the network. Every HTTP call must go through an injected mock;
// anything that falls through to the global fetch fails loudly.
beforeEach(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("Unmocked network call: tests must inject fetch.");
  });
  delete process.env.PSYKE_API_KEY;
  delete process.env.PSYKE_API_BASE_URL;
  delete process.env.PSYKE_CREDENTIALS_FILE;
  process.env.HOME = FAKE_HOME;
  process.env.USERPROFILE = FAKE_HOME;
});
