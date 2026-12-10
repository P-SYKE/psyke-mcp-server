/**
 * Offline phone-number cleaning: normalize to E.164, de-duplicate, and report
 * what could not be parsed. No network access and no API key.
 */
import { isSupportedCountry, parsePhoneNumberFromString } from "libphonenumber-js";
import type { CountryCode } from "libphonenumber-js";

export interface InvalidNumber {
  /** The input as received, truncated to 40 characters. */
  input: string;
  reason: "empty" | "not_a_phone_number" | "invalid_for_region";
}

export interface FormatStats {
  input_count: number;
  valid_unique: number;
  duplicates_removed: number;
  invalid_count: number;
  /** Inputs without "+" that were only valid when read as full international digits. */
  assumed_international: number;
  default_country: string | null;
}

export interface FormatResult {
  valid_e164: string[];
  duplicates_removed: number;
  invalid: InvalidNumber[];
  stats: FormatStats;
}

/** Returns the upper-cased region if libphonenumber knows it, otherwise undefined. */
export function toSupportedCountry(country: string | undefined | null): CountryCode | undefined {
  if (!country) return undefined;
  const upper = country.trim().toUpperCase();
  return isSupportedCountry(upper) ? (upper as CountryCode) : undefined;
}

const MAX_INPUT_LENGTH = 64;
const PHONE_CHARS = /^[\d\s().\-+]+$/;

function clip(value: string): string {
  return value.length > 40 ? `${value.slice(0, 40)}...` : value;
}

/**
 * Normalizes one raw value. Returns the E.164 string (with "+") or a reason.
 *
 * - "+..." and "00..." are read as international numbers.
 * - Other values are read as national numbers of `country` when one is given.
 * - If that fails (or no country is given) the digits are tried as a full
 *   international number, because exported lists often drop the "+".
 */
export function normalizeOne(
  raw: string,
  country?: CountryCode,
): { e164: string; assumedInternational: boolean } | { reason: InvalidNumber["reason"] } {
  const value = raw.trim();
  if (value === "") return { reason: "empty" };
  if (value.length > MAX_INPUT_LENGTH || !PHONE_CHARS.test(value)) return { reason: "not_a_phone_number" };

  const digits = value.replace(/\D/g, "");
  if (digits.length < 5 || digits.length > 17) return { reason: "not_a_phone_number" };

  let explicitInternational: string | undefined;
  if (value.startsWith("+")) explicitInternational = `+${digits}`;
  else if (value.startsWith("00")) explicitInternational = `+${digits.slice(2)}`;

  if (explicitInternational !== undefined) {
    const parsed = parsePhoneNumberFromString(explicitInternational);
    return parsed?.isValid() ? { e164: parsed.number, assumedInternational: false } : { reason: "invalid_for_region" };
  }

  if (country) {
    const national = parsePhoneNumberFromString(value, country);
    if (national?.isValid()) return { e164: national.number, assumedInternational: false };
  }

  const international = parsePhoneNumberFromString(`+${digits}`);
  if (international?.isValid()) return { e164: international.number, assumedInternational: true };

  return { reason: country ? "invalid_for_region" : "not_a_phone_number" };
}

/**
 * Cleans a list: trims, normalizes to E.164, removes duplicates (first
 * occurrence wins, input order kept) and collects what failed.
 */
export function formatE164(numbers: readonly string[], defaultCountry?: string): FormatResult {
  const country = toSupportedCountry(defaultCountry);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: InvalidNumber[] = [];
  let duplicates = 0;
  let assumedInternational = 0;

  for (const raw of numbers) {
    const text = typeof raw === "string" ? raw : String(raw);
    const result = normalizeOne(text, country);
    if ("reason" in result) {
      invalid.push({ input: clip(text.trim()), reason: result.reason });
      continue;
    }
    if (seen.has(result.e164)) {
      duplicates += 1;
      continue;
    }
    seen.add(result.e164);
    valid.push(result.e164);
    if (result.assumedInternational) assumedInternational += 1;
  }

  return {
    valid_e164: valid,
    duplicates_removed: duplicates,
    invalid,
    stats: {
      input_count: numbers.length,
      valid_unique: valid.length,
      duplicates_removed: duplicates,
      invalid_count: invalid.length,
      assumed_international: assumedInternational,
      default_country: country ?? null,
    },
  };
}

/** Countries for which the PSYKE API applies a stricter rule than "9 or more digits". */
export const ORDER_COUNTRY_RULES: Readonly<Record<string, string>> = {
  KR: "mobile numbers only: 8210 followed by 8 digits",
  RU: "mobile numbers only: 79 followed by 9 digits",
  US: "1 followed by 10 digits",
};

/**
 * Mirrors the number rule the PSYKE API applies to each line of an order
 * upload, so local counts and estimates match what the server will accept.
 * Takes the digits of one line and the order country; returns the digits as
 * the server stores them, or null when the server rejects the line.
 */
export function normalizeForOrder(digits: string, country: string): string | null {
  if (digits === "") return null;
  let d = digits;
  switch (country.toUpperCase()) {
    case "KR":
      if (d.startsWith("010") && d.length === 11) d = `8210${d.slice(3)}`;
      else if (d.startsWith("82010") && d.length === 13) d = `8210${d.slice(5)}`;
      else if (!(d.startsWith("8210") && d.length === 12)) return null;
      return d;
    case "RU":
      if (d.startsWith("89") && d.length === 11) d = `7${d.slice(1)}`;
      else if (d.startsWith("9") && d.length === 10) d = `7${d}`;
      else if (!(d.startsWith("79") && d.length === 11)) return null;
      return d;
    case "US":
      if (d.length === 10) d = `1${d}`;
      else if (!(d.startsWith("1") && d.length === 11)) return null;
      return d;
    default:
      return d.length >= 9 ? d : null;
  }
}
