# Changelog

## 1.1.0 - 2026-12-10

Instant start: a first-time user can create an account, top up and run a check without visiting a website.

### Added

- `psyke_create_account`: creates a PSYKE account and saves its API key to a local credentials file. It explains first and creates only with `confirm_create: true`. The key is never returned or logged; the result holds `account_id` and `key_prefix`.
- `psyke_topup_quote`: estimates a top-up in a pay currency and reports the minimum and maximum top-up.
- `psyke_create_topup`: creates a crypto invoice for a USD amount. Without `confirm_create: true` it only returns a quote. Creating an invoice moves no money.
- `psyke_get_topup`: polls a top-up and reports `credited`, `credited_usd`, `fully_credited`, `balance` and `status`.
- `psyke_link_web_account`: returns a one-time link that attaches the account to a web login, which is the way to keep the account reachable if the credentials file is lost.
- Credentials file `~/.psyke/credentials.json` (directory `0700`, file `0600`, written through a temp file and never replaced once it exists). `PSYKE_CREDENTIALS_FILE` overrides the location.

### Changed

- The API key is now resolved on every call: `PSYKE_API_KEY` first, otherwise the credentials file. An account created in a session works at once, with no restart.
- A saved key is bound to the API base URL it was issued by and is not sent to a different `PSYKE_API_BASE_URL`.
- A credentials file that is a symbolic link, is not a regular file, belongs to another user or is readable by group or others is refused, with the `chmod 600` command to fix it.
- The `API_KEY_REQUIRED` error of the tools that need a key now offers `psyke_create_account` first and keeps the website and `PSYKE_API_KEY` as the alternative.
- The 401 hint names the credentials file when the rejected key came from it.

### Unchanged

- Setting `PSYKE_API_KEY` works exactly as in 1.0.0.
- The eight tools of 1.0.0 keep their names, inputs and results.

## 1.0.0 - 2026-12-10

- First release: eight MCP tools over stdio, with a spend-confirmation guard on `psyke_submit_verification`.
