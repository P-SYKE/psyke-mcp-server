/**
 * Static reference data used when no API key is configured, plus the limits
 * and links the tools quote. Nothing here is fetched at runtime.
 *
 * The prices are a snapshot and are only ever shown as "indicative". The live
 * catalog (GET /services) is the source of truth and can change at any time.
 */

export const DEFAULT_BASE_URL = "https://api.p-syke.com/api/reseller";

export const LINKS = {
  product: "https://p-syke.com/numbercheck/",
  docs: "https://p-syke.com/docs",
  tools: "https://p-syke.com/tools",
  console: "https://p-syke.com/console/",
} as const;

/** Minimum number of valid, unique numbers the API accepts per order. */
export const MIN_ORDER_NUMBERS = 2000;

/** Maximum size of the uploaded number list accepted by the API (20 MB). */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/** Maximum length of an Idempotency-Key accepted by the API. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 64;

/** Date of the snapshot below (YYYY-MM-DD). */
export const FALLBACK_AS_OF = "2026-12-10";

export interface ServiceInfo {
  code: string;
  name: string;
  platform: string;
  /** USD per valid, unique number. */
  price_per_number: number;
}

/**
 * Indicative offline snapshot of the service catalog, taken on FALLBACK_AS_OF.
 * It is a subset of the live catalog; services that are not listed here can
 * still be ordered when the live catalog (psyke_list_services) offers them.
 */
export const FALLBACK_SERVICES: readonly ServiceInfo[] = [
  { code: "tg-active", name: "Telegram active + registered", platform: "telegram", price_per_number: 0.0004 },
  { code: "ws-active", name: "WhatsApp active check", platform: "whatsapp", price_per_number: 0.00014338 },
  { code: "ws-registered", name: "WhatsApp registered check", platform: "whatsapp", price_per_number: 0.00001544 },
  { code: "facebook", name: "Facebook registered check", platform: "facebook", price_per_number: 0.00005074 },
  { code: "instagram", name: "Instagram registered check", platform: "instagram", price_per_number: 0.00005074 },
  { code: "amazon", name: "Amazon registered check", platform: "amazon", price_per_number: 0.00024265 },
  { code: "binance", name: "Binance registered check", platform: "binance", price_per_number: 0.00132353 },
  { code: "empty-number", name: "Invalid-number detection", platform: "other", price_per_number: 0.00035294 },
  { code: "overseas-carrier", name: "Overseas carrier lookup", platform: "other", price_per_number: 0.000375 },
];

export function findFallbackService(code: string): ServiceInfo | undefined {
  return FALLBACK_SERVICES.find((s) => s.code === code);
}

export const INDICATIVE_NOTICE =
  `Indicative estimate from an offline price snapshot dated ${FALLBACK_AS_OF}. ` +
  "Live prices can differ. With an API key (psyke_create_account creates one, or set PSYKE_API_KEY) the estimate uses the live catalog; " +
  "the dry run of psyke_submit_verification then shows the price that will be charged. " +
  `See ${LINKS.product} and ${LINKS.docs}.`;

/** Minimum top-up quoted before an account exists. The account response and psyke_topup_quote give the live value. */
export const INDICATIVE_MIN_TOPUP_USD = "15.00";

export const NO_KEY_MESSAGE =
  "This tool needs a PSYKE API key and none is configured. " +
  "Fastest: call psyke_create_account. It creates an account from here, with no website visit, and saves the key on this machine " +
  "(it explains what it will do first and creates nothing without confirm_create: true). Then top up with psyke_create_topup and run the check. " +
  `Alternative: get a key at ${LINKS.product} (API reference: ${LINKS.docs}), then add ` +
  'PSYKE_API_KEY to the "env" block of this MCP server in your client configuration and restart the client. ' +
  "psyke_format_e164 and psyke_estimate_cost work without a key.";

/** Formats a USD amount the same way the API formats `cost` (6 decimal places). */
export function formatUsd(amount: number): string {
  return amount.toFixed(6);
}
