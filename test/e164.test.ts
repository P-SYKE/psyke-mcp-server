import { describe, expect, it } from "vitest";

import { formatE164, normalizeOne, toSupportedCountry } from "../src/e164.js";

describe("formatE164", () => {
  it("normalizes national numbers with a default country", () => {
    const r = formatE164(["(415) 555-2671", "415.555.2672", " 4155552673 "], "US");
    expect(r.valid_e164).toEqual(["+14155552671", "+14155552672", "+14155552673"]);
    expect(r.invalid).toEqual([]);
    expect(r.stats).toMatchObject({ input_count: 3, valid_unique: 3, duplicates_removed: 0, invalid_count: 0, default_country: "US" });
  });

  it("accepts + and 00 international prefixes regardless of the default country", () => {
    const r = formatE164(["+82 10-1234-5678", "0044 20 7946 0958"], "US");
    expect(r.valid_e164).toEqual(["+821012345678", "+442079460958"]);
  });

  it("reads digits without + as international when no country is given", () => {
    const r = formatE164(["14155552671", "821012345678"]);
    expect(r.valid_e164).toEqual(["+14155552671", "+821012345678"]);
    expect(r.stats.assumed_international).toBe(2);
    expect(r.stats.default_country).toBeNull();
  });

  it("removes duplicates across formats and keeps first-seen order", () => {
    const r = formatE164(["4155552671", "+1 415 555 2671", "1-415-555-2671", "4155552672"], "US");
    expect(r.valid_e164).toEqual(["+14155552671", "+14155552672"]);
    expect(r.duplicates_removed).toBe(2);
    expect(r.stats.duplicates_removed).toBe(2);
  });

  it("reports invalid entries with a reason and never throws", () => {
    const r = formatE164(["", "   ", "hello", "123", "+1 415 555", "4155552671", "x".repeat(500)], "US");
    expect(r.valid_e164).toEqual(["+14155552671"]);
    expect(r.invalid.map((i) => i.reason)).toEqual(["empty", "empty", "not_a_phone_number", "not_a_phone_number", "invalid_for_region", "not_a_phone_number"]);
    expect(r.stats.invalid_count).toBe(6);
    // Inputs are clipped so a junk entry cannot flood the output.
    expect(Math.max(...r.invalid.map((i) => i.input.length))).toBeLessThanOrEqual(43);
  });

  it("ignores a default country that libphonenumber does not know", () => {
    expect(toSupportedCountry("zz")).toBeUndefined();
    expect(toSupportedCountry("kr")).toBe("KR");
    const r = formatE164(["01012345678", "+821012345678"], "ZZ");
    expect(r.valid_e164).toEqual(["+821012345678"]);
    expect(r.stats.default_country).toBeNull();
  });

  it("handles a large list", () => {
    const list = Array.from({ length: 5000 }, (_, i) => `415555${String(i % 2500).padStart(4, "0")}`);
    const r = formatE164(list, "US");
    expect(r.stats.valid_unique + r.stats.invalid_count + r.stats.duplicates_removed).toBe(5000);
    expect(r.stats.duplicates_removed).toBeGreaterThanOrEqual(2400);
  });
});

describe("normalizeOne", () => {
  it("falls back to international digits when the national reading is invalid", () => {
    expect(normalizeOne("821012345678", "US")).toEqual({ e164: "+821012345678", assumedInternational: true });
  });
  it("rejects letters and over-long input", () => {
    expect(normalizeOne("call me")).toEqual({ reason: "not_a_phone_number" });
    expect(normalizeOne("1".repeat(30))).toEqual({ reason: "not_a_phone_number" });
  });
});
