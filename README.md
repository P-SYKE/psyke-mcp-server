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
| `psyke_estimate_cost` | Optional | Estimates the total USD cost for a `service_code` and a `count` (or a list of `numbers`). Uses the live price when a key is set; otherwise an indicative estimate from a dated offline price snapshot, labelled as such. |
| `psyke_list_services` | Yes | Lists live service codes (`tg-active`, `ws-registered`, ...), their platform and the current `price_per_number` in USD. |
| `psyke_list_countries` | Yes | Lists supported country codes, names and calling codes, with an optional `query` filter. |
| `psyke_get_balance` | Yes | Returns the wallet `token_balance` and `currency` (USD). |
| `psyke_submit_verification` | Yes | Submits a bulk verification order from `numbers` or `input_file_path`. **Spends wallet balance**, and only with `confirm_charge: true`. |
| `psyke_get_order` | Yes | Polls an order: status (`draft`, `queued`, `running`, `completed`, `failed`; the last two are final), counts, timestamps and the failure message. |
| `psyke_get_result` | Yes | Fetches the result of a completed order as counts plus a preview, and optionally saves the full file to `output_path`. |

A typical session: clean the list with `psyke_format_e164`, price it with `psyke_estimate_cost`, review the dry run from `psyke_submit_verification`, confirm, poll `psyke_get_order` every 30 to 60 seconds, then read the result with `psyke_get_result`.

## Safety behaviour of `psyke_submit_verification`

An accepted order is charged to the prepaid wallet immediately, so this tool is built so that an agent cannot spend balance by accident.

1. **No charge without `confirm_charge: true`.** When `confirm_charge` is missing or `false`, the tool sends no order. It returns a dry run: the service, the country, the local number counts, the estimated cost at the live price, the current wallet balance and an `idempotency_key`. Only the boolean `true` confirms; a string such as `"true"` does not.
2. **The dry run counts what the API will bill.** Numbers are counted with the API's own rules: lines are split the way the API splits them, duplicates are merged, and the stricter country rules are applied (KR: mobile numbers `8210...` only; RU: mobile numbers `79...` only; US: `1` plus 10 digits; elsewhere at least 9 digits). Numbers the API would reject are reported and left out of the estimate. The dry run also checks the service code and the country against the live catalog. A list below the minimum of 2000 valid, unique numbers is refused locally.
3. **A repeated call cannot charge twice.** Every order is sent with an `Idempotency-Key`. When you do not pass one, the key is derived from the service code, the country and the exact number list, so the same request always carries the same key, also after a restart or a lost answer. If a call times out and is simply repeated, the API returns the original order (`replayed: true`) and charges nothing new. A consequence: to order an identical list a second time on purpose, pass a new `idempotency_key` of your own.
4. **The confirmation is tied to the dry run.** A key issued by a dry run is refused when the list, the service code or the country of the confirmed call differ from that dry run. Pass `max_cost_usd` (the dry run suggests the value) and the order is also not sent when the price has risen above what was approved. After the order, the tool compares the billed count with the local count and says so when they differ.
5. **Honest failure reports.** An order the API rejects says `charged: false`. If the connection drops or an answer does not come from the API after the order was sent, the tool reports `charged: "unknown"` and tells the caller to repeat the call with the same key instead of guessing. A confirmed call that stops before sending anything reports `charged_by_this_call: false` only, because an earlier attempt with the same key may have gone through. A replay of an order that failed and was refunded is reported as such, not as a running order.
6. **A confirmed call goes straight to the order request.** The API looks up the key first and validates the service and the country itself, so a retry is never blocked by a catalog lookup. The one exception is the price check you ask for with `max_cost_usd`.
7. **Files are read carefully.** `input_file_path` must be an absolute path to a regular file (no symlinks or directories) of at most 20 MB, in UTF-8, with one phone number per line and nothing else. Any other file is refused and nothing is uploaded.

Failed orders are refunded by the API.

## Safety behaviour of `psyke_get_result`

- Returns the total row count, the byte size, the column names and the first rows only: 50 by default, 200 at most, and never more than about 40,000 characters in total.
- Rows are counted as CSV records, so a quoted cell that contains a line break is one row. The delimiter is read from the header line.
- Writes the full file only when you pass `output_path`: an absolute path ending in `.csv`, `.tsv` or `.txt`, in a directory that already exists.
- Never replaces an existing file unless you also pass `overwrite: true`. Symlinks, directories and paths containing `..` are refused.

## Errors

API errors come back as tool errors with the API's `code` and `message`, the HTTP status, a short hint and, for rate limits (HTTP 429), `retry_after_seconds`. Codes include `MIN_NUMBERS`, `UNKNOWN_SERVICE`, `UNKNOWN_COUNTRY`, `FILE_TOO_LARGE`, `VALIDATION_ERROR`, `INSUFFICIENT_BALANCE`, `NOT_FOUND`, `NOT_READY` and `throttled`. Requests time out instead of hanging. Problems on your own machine have their own codes, for example `OUTPUT_NOT_WRITABLE` and `OUTPUT_WRITE_FAILED` when a result cannot be saved.

## Offline reference data

Without a key, `psyke_estimate_cost` prices from a snapshot of the service catalog that ships with the package. The snapshot is dated, covers a subset of the live service codes and is always labelled indicative; a code that is missing from it returns an error that points to the live catalog. There is no offline country list: country codes come from `psyke_list_countries`, which needs a key.

## Command line

The server takes no arguments and speaks MCP over stdio. `--version` and `--help` print to stderr. Any other argument is an error (exit code 2); there is no HTTP transport in this version.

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
