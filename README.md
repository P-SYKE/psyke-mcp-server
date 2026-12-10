# psyke-mcp-server

An MCP server for [PSYKE Number Intelligence](https://p-syke.com/numbercheck/). It lets Claude Desktop, Cursor, Claude Code and other MCP clients clean phone-number lists and run bulk registration checks (Telegram, WhatsApp and more) through the PSYKE API.

- **Two tools work with no account and no API key.** `psyke_format_e164` cleans and de-duplicates a list offline, and `psyke_estimate_cost` prices a job.
- **You can start without an account.** `psyke_create_account` creates one from the conversation, with no website visit, and `psyke_create_topup` gives you an invoice to fund it.
- **Spending is guarded.** The one tool that spends wallet balance returns a dry-run estimate first and only places the order after an explicit `confirm_charge: true`. Creating an account or an invoice needs an explicit `confirm_create: true` in the same way.
- **Large results stay out of the conversation.** Results come back as counts plus a short preview; the full file goes to disk only when you name a path.

## Install

The server runs over stdio with `npx`. Node.js 18 or newer is required.

`PSYKE_API_KEY` is optional. Leave the `env` block out to use the keyless tools, or to [start without an account](#start-without-an-account).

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

## Start without an account

New in 1.1.0. Install the server without a key (leave the `env` block out), then ask your assistant to set you up. It takes three steps:

1. **Create an account.** `psyke_create_account` first explains what it will do and creates nothing. After you agree, it is called with `confirm_create: true`, creates an account with a zero balance and saves the API key on your machine. The key is never shown in the conversation; you see the account id and a short key prefix. No email address or password is asked for.
2. **Top up.** `psyke_create_topup` first returns a quote. With `confirm_create: true` it creates a crypto invoice and returns the address, the exact amount, the currency and the network. Creating the invoice moves no money: you pay it yourself from your own wallet, in exactly that currency on that network. `psyke_get_topup` then reports when the wallet is credited (`credited: true`); polling it every 30 to 60 seconds is enough. `psyke_topup_quote` shows the minimum (currently 15 USD) and maximum top-up. **Create an invoice only when you are going to pay it:** an invoice cannot be cancelled, and unpaid invoices count against a limit that blocks new ones for up to 24 hours (see below).
3. **Run.** The other tools now work with the saved key, with no restart: `psyke_estimate_cost`, then `psyke_submit_verification`.

### Where the key is kept

- The key is saved to `~/.psyke/credentials.json` (directory mode `0700`, file mode `0600`). Set `PSYKE_CREDENTIALS_FILE` to an absolute path to keep it somewhere else.
- The file holds `api_key`, `account_id`, `key_prefix`, `created_at` and `base_url`. The key is only ever sent to the `base_url` it was issued by; with a different `PSYKE_API_BASE_URL` the server refuses to use it.
- `PSYKE_API_KEY` wins when it is set: the file is then not read at all.
- The server refuses a credentials file that is a symbolic link or that other users can read, and tells you to run `chmod 600` on it. It never replaces an existing credentials file, and `psyke_create_account` refuses (`ACCOUNT_ALREADY_CONFIGURED`) while a key is configured.
- **To stop using the account on this machine,** move or delete the file. Delete it only when the balance is spent or the account is linked to a web account (see below), because the file is the only copy of the key.
- **To switch to another key,** set `PSYKE_API_KEY` (it takes precedence), or move the file away and run `psyke_create_account` again for a new, separate account. This server cannot revoke or re-issue a key. If a key may have been exposed, link the account to a web account first and replace the key from the website. Link before you replace the key: only the key that `psyke_create_account` saved can request the link.
- **If the saved key is rejected (HTTP 401)** and the account was linked, sign in at https://p-syke.com/ , create a replacement key there and set it as `PSYKE_API_KEY` (it wins over the file; restart the server), or move the credentials file away once you no longer need it. If the account was never linked, the key cannot be sent again.

### If you lose the file

**PSYKE keeps no copy of the key that it could send you again.** If `credentials.json` is lost and the account is not linked, the account and its balance cannot be reached any more. To prevent that, link the account to a web account, ideally before you top up: `psyke_link_web_account` returns a link that you open in a browser while signed in at https://p-syke.com/ . The link works once, expires after 15 minutes, and makes the first signed-in person who opens it the owner of the account, so do not share it. After linking, the account and its balance are reachable from the website as well, and the saved key keeps working.

Linking has three rules:

- **An account links once, to one web user.** After the link was used, no further link can be issued: `psyke_link_web_account` answers `ALREADY_LINKED`, and the account is managed at https://p-syke.com/ . It cannot be linked to a second person or moved to another web account from here.
- **While a link is unused or expired, you can ask for a new one.** The older link then stops working.
- **Only the original key can link.** The key that `psyke_create_account` saved is the only one that can request the link. A `PSYKE_API_KEY` created on the website, or a replacement key, is refused with `LINK_KEY_NOT_ALLOWED`. So link while the original key still exists.

If creating accounts this way is not available, or a limit is reached, the tool says so and points to https://p-syke.com/numbercheck/ , where you can create an account and a key as before.

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `PSYKE_API_KEY` | No | Your PSYKE API key (starts with `rsl_live_`). Sent only as the `X-Reseller-API-Key` header to the API base URL. When set, it is used instead of the credentials file. |
| `PSYKE_CREDENTIALS_FILE` | No | Absolute path of the file where `psyke_create_account` saves its key. Default: `~/.psyke/credentials.json`. |
| `PSYKE_API_BASE_URL` | No | API base URL. Default: `https://api.p-syke.com/api/reseller`. Must be `https` (plain `http` is accepted for `localhost` only). |

Every tool except `psyke_format_e164`, `psyke_estimate_cost` and `psyke_create_account` needs a key: either `PSYKE_API_KEY`, or the key that `psyke_create_account` saved.

To use a key from the website, get one from [PSYKE Number Intelligence](https://p-syke.com/numbercheck/) and set `PSYKE_API_KEY` as shown above. The API is described in the [API docs](https://p-syke.com/docs).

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
| `psyke_create_account` | No | Creates an account and saves its API key to the credentials file. Explains first; creates only with `confirm_create: true`. Returns `account_id` and `key_prefix`, never the key. |
| `psyke_topup_quote` | Yes | Estimates what a top-up of `usd_amount` costs in `pay_currency`, with the minimum and maximum top-up. Creates nothing. |
| `psyke_create_topup` | Yes | Creates a crypto invoice for `usd_amount` in `pay_currency`. Returns a quote first; creates the invoice only with `confirm_create: true`. Moves no money by itself. An invoice cannot be cancelled, so create one only to pay it. |
| `psyke_get_topup` | Yes | Polls a top-up: `credited` (the deciding field), `credited_usd`, `balance` and `status`. Poll every 30 to 60 seconds. |
| `psyke_link_web_account` | Yes | Returns a one-time link that attaches an account made with `psyke_create_account` to one web login. An account links once, and only with the key that tool saved. |

"Yes" in the API key column means `PSYKE_API_KEY` or the key saved by `psyke_create_account`.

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

## Safety behaviour of `psyke_create_account` and `psyke_create_topup`

- **Nothing is created without `confirm_create: true`.** Without it, `psyke_create_account` makes no request at all and `psyke_create_topup` only reads a quote. Only the boolean `true` confirms.
- **The key is saved before the tool answers, and is never printed.** The server first checks that the credentials file can be written, then asks for the account, then writes the file. If the write still fails after the account exists, the result says so in capital letters, the key is written to a new `0600` file in the system temp directory instead, and the result names that file and how to move it into place. Calling `psyke_create_account` again then saves the same key and creates no second account.
- **A lost answer is reported as unknown.** If the connection drops while the account is being created, the tool says that an account may or may not exist. Such an account is empty and its key was never delivered, so trying again once is harmless. The same holds for an invoice: no money moves until you pay, though an invoice that was created still counts against the limit of unpaid top-ups.
- **No automatic retries.** Neither request is repeated by the server. Each confirmed call that succeeds creates one more account or invoice.
- **Do not create invoices you will not pay.** There is no way to cancel an invoice. `psyke_create_topup` is refused with `TOO_MANY_OPEN_TOPUPS` when the account has too many unpaid top-ups (the limit counts the last hour and the last 24 hours) or while another top-up request for the same account is still in progress. Then pay an existing invoice (`psyke_get_topup` with its `topup_id` shows the address and amount again) or wait; creating more does not help. Create top-ups one at a time.
- **Account creation is rate limited.** Requests to create an account are limited per network address, and refused requests count too. On `throttled` the tool returns `retry_after_seconds`; wait that long and do not retry in a loop. `IP_ACCOUNT_LIMIT` counts the last 24 hours.
- **Polling a top-up faster is pointless.** The payment provider is asked at most once every 5 seconds per top-up, and calls in between return the same stored answer. Poll every 30 to 60 seconds. Keep polling a top-up you have paid, even days later: the poll is what gets a late payment credited.
- **A top-up is credited when `credited` is true.** `psyke_get_topup` decides on that field and not on the payment status. When only part of the payment arrived, `credited_usd` is less than `usd_amount` and the tool says the top-up is partly credited.

## Safety behaviour of `psyke_get_result`

- Returns the total row count, the byte size, the column names and the first rows only: 50 by default, 200 at most, and never more than about 40,000 characters in total.
- Rows are counted as CSV records, so a quoted cell that contains a line break is one row. The delimiter is read from the header line.
- Writes the full file only when you pass `output_path`: an absolute path ending in `.csv`, `.tsv` or `.txt`, in a directory that already exists.
- Never replaces an existing file unless you also pass `overwrite: true`. Symlinks, directories and paths containing `..` are refused.

## Errors

API errors come back as tool errors with the API's `code` and `message`, the HTTP status, a short hint and, for rate limits (HTTP 429), `retry_after_seconds`. Codes include `MIN_NUMBERS`, `UNKNOWN_SERVICE`, `UNKNOWN_COUNTRY`, `FILE_TOO_LARGE`, `VALIDATION_ERROR`, `INSUFFICIENT_BALANCE`, `NOT_FOUND`, `NOT_READY` and `throttled`. The account and top-up tools add `ACCOUNT_ALREADY_CONFIGURED`, `IP_ACCOUNT_LIMIT`, `DAILY_ACCOUNT_CAP`, `AMOUNT_TOO_LOW`, `AMOUNT_TOO_HIGH`, `UNSUPPORTED_CURRENCY`, `TOO_MANY_OPEN_TOPUPS`, `PAYMENT_REJECTED`, `PAYMENT_UNAVAILABLE`, `QUOTE_UNAVAILABLE`, `NOT_INSTANT_ACCOUNT`, `ALREADY_LINKED` and `LINK_KEY_NOT_ALLOWED`, and the credentials file has `CREDENTIALS_FILE_PERMISSIONS`, `CREDENTIALS_FILE_UNSAFE`, `CREDENTIALS_FILE_INVALID`, `CREDENTIALS_BASE_URL_MISMATCH`, `CREDENTIALS_NOT_WRITABLE` and `CREDENTIALS_WRITE_FAILED`. Requests time out instead of hanging. Problems on your own machine have their own codes, for example `OUTPUT_NOT_WRITABLE` and `OUTPUT_WRITE_FAILED` when a result cannot be saved.

## Offline reference data

Without a key, `psyke_estimate_cost` prices from a snapshot of the service catalog that ships with the package. The snapshot is dated, covers a subset of the live service codes and is always labelled indicative; a code that is missing from it returns an error that points to the live catalog. There is no offline country list: country codes come from `psyke_list_countries`, which needs a key.

## Command line

The server takes no arguments and speaks MCP over stdio. `--version` and `--help` print to stderr. Any other argument is an error (exit code 2); there is no HTTP transport in this version.

## Privacy and security

- The API key is read from the environment or from the credentials file, sent only to the API base URL (a saved key only to the URL it was issued by), and redacted from every tool result, error and log line.
- `psyke_create_account` sends no personal details: only the name and version of this server. The key it receives goes to the credentials file and nowhere else.
- The server writes protocol messages to stdout and its few log lines to stderr.
- `psyke_format_e164` never uses the network. `psyke_estimate_cost` uses it only when a key is configured.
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
