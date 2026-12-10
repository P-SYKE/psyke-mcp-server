# psyke-mcp-server

An MCP server for [PSYKE Number Intelligence](https://p-syke.com/numbercheck/). It lets Claude Desktop, Cursor, Claude Code and other MCP clients clean phone-number lists and run bulk registration checks (Telegram, WhatsApp and more) through the PSYKE API.

- **Two tools work with no account and no API key.** `psyke_format_e164` cleans and de-duplicates a list offline, and `psyke_estimate_cost` prices a job.
- **Spending is guarded.** The one tool that spends wallet balance returns a dry-run estimate first and only places the order after an explicit `confirm_charge: true`.
- **Large results stay out of the conversation.** Results come back as counts plus a short preview; the full file goes to disk only when you name a path.

## Install

The server runs over stdio with `npx`. Node.js 18 or newer is required.

`PSYKE_API_KEY` is optional. Leave the `env` block out to use only the keyless tools.

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings > Developer > Edit Config), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "psyke": {
      "command": "npx",
      "args": ["-y", "psyke-mcp-server"],
      "env": {
        "PSYKE_API_KEY": "rsl_live_your_key_here"
      }
    }
  }
}
```

### Cursor

Add the same block to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "psyke": {
      "command": "npx",
      "args": ["-y", "psyke-mcp-server"],
      "env": {
        "PSYKE_API_KEY": "rsl_live_your_key_here"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add psyke --env PSYKE_API_KEY=rsl_live_your_key_here -- npx -y psyke-mcp-server
```

Without a key:

```bash
claude mcp add psyke -- npx -y psyke-mcp-server
```

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `PSYKE_API_KEY` | No | Your PSYKE API key (starts with `rsl_live_`). Needed by every tool except `psyke_format_e164` and `psyke_estimate_cost`. Sent only as the `X-Reseller-API-Key` header to the API base URL. |
| `PSYKE_API_BASE_URL` | No | API base URL. Default: `https://api.p-syke.com/api/reseller`. Must be `https` (plain `http` is accepted for `localhost` only). |

Get a key from [PSYKE Number Intelligence](https://p-syke.com/numbercheck/). The API is described in the [API docs](https://p-syke.com/docs).

## Tools

| Tool | API key | What it does |
|---|---|---|
| `psyke_format_e164` | No (runs locally) | Cleans a list of phone numbers: normalizes to E.164, removes duplicates and reports invalid entries. Returns `valid_e164`, `duplicates_removed`, `invalid` and `stats`. |
| `psyke_estimate_cost` | Optional | Estimates the total USD cost for a `service_code` and a `count` (or a list of `numbers`). Uses the live price when a key is set; otherwise an indicative offline estimate, labelled as such. |
| `psyke_list_services` | Yes | Lists live service codes (`tg-active`, `ws-registered`, ...), their platform and the current `price_per_number` in USD. |
| `psyke_list_countries` | Yes | Lists supported country codes, names and calling codes, with an optional `query` filter. |
| `psyke_get_balance` | Yes | Returns the wallet `token_balance` and `currency` (USD). |
| `psyke_submit_verification` | Yes | Submits a bulk verification order from `numbers` or `input_file_path`. **Spends wallet balance**, and only with `confirm_charge: true`. |
| `psyke_get_order` | Yes | Polls an order: status (`queued`, `running`, `completed`, `failed`), counts, timestamps and the failure message. |
| `psyke_get_result` | Yes | Fetches the result of a completed order as counts plus a preview, and optionally saves the full file to `output_path`. |

A typical session: clean the list with `psyke_format_e164`, price it with `psyke_estimate_cost`, review the dry run from `psyke_submit_verification`, confirm, poll `psyke_get_order` every 30 to 60 seconds, then read the result with `psyke_get_result`.

## Safety behaviour of `psyke_submit_verification`

An accepted order is charged to the prepaid wallet immediately, so this tool is built so that an agent cannot spend balance by accident.

1. **No charge without `confirm_charge: true`.** When `confirm_charge` is missing or `false`, the tool sends no order. It returns a dry run: the service, the country, the local number counts, the estimated cost, the current wallet balance and an `idempotency_key`. Only the boolean `true` confirms; a string such as `"true"` does not.
2. **Checks run before the charge.** Number count (minimum 2000 valid, unique numbers), the file, the service code and the country are all validated first. If any check fails, nothing is submitted.
3. **Retries cannot double-charge.** Every order is sent with an `Idempotency-Key`. If you do not pass `idempotency_key`, one is generated and returned. Pass the same key again when confirming a dry run or retrying after a timeout: the API then returns the original order (`replayed: true`) and charges nothing new. A replay returns the original order even when the new arguments differ, and the tool says so. The server never reuses a key on its own; a call without `idempotency_key` always gets a fresh one.
4. **Honest failure reports.** An order the API rejects says `charged: false`. If the connection drops or an answer does not come from the API after the order was sent, the tool reports `charged: "unknown"` and tells the caller to retry with the same key instead of guessing.
5. **Files are read carefully.** `input_file_path` must be an absolute path to a regular file (no symlinks or directories) of at most 20 MB, in UTF-8, with one phone number per line and nothing else. Any other file is refused and nothing is uploaded.

Failed orders are refunded by the API.

## Safety behaviour of `psyke_get_result`

- Returns the total row count, the byte size, the column names and the first rows only: 50 by default, 200 at most.
- Writes the full file only when you pass `output_path`: an absolute path ending in `.csv`, `.tsv` or `.txt`, in a directory that already exists.
- Never replaces an existing file unless you also pass `overwrite: true`. Symlinks, directories and paths containing `..` are refused.

## Errors

API errors come back as tool errors with the API's `code` and `message`, the HTTP status, a short hint and, for rate limits (HTTP 429), `retry_after_seconds`. Codes include `MIN_NUMBERS`, `UNKNOWN_SERVICE`, `UNKNOWN_COUNTRY`, `FILE_TOO_LARGE`, `VALIDATION_ERROR`, `INSUFFICIENT_BALANCE`, `NOT_FOUND`, `NOT_READY` and `throttled`. Requests time out instead of hanging.

## Privacy and security

- The API key is read from the environment, sent only to the API base URL, and redacted from every tool result, error and log line.
- The server writes protocol messages to stdout and its few log lines to stderr.
- `psyke_format_e164` never uses the network. `psyke_estimate_cost` uses it only when a key is set.
- Phone numbers are sent to the PSYKE API only by `psyke_submit_verification` with `confirm_charge: true`.

Only check numbers you are entitled to process, and follow the laws and platform terms that apply to you.

## Development

```bash
npm install
npm test          # vitest; all HTTP is mocked
npm run build     # strict TypeScript build to dist/
```

## Links

- Product overview: https://p-syke.com/numbercheck/
- API docs: https://p-syke.com/docs
- Free browser utilities: https://p-syke.com/tools
- PSYKE Console (companion desktop app): https://p-syke.com/console/

## License

MIT
