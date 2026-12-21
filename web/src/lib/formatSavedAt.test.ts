import { expect, it } from "vitest";
import { formatSavedAt } from "./formatSavedAt";

it("shows the confirmed UTC instant and preserves the unknown legacy clock", () => {
  const created_at = "2026-11-09T22:44:26";
  expect(formatSavedAt({ created_at, saved_at_utc: "2026-11-09T19:44:26Z" }))
    .toMatch(/19:44:26 UTC$/);
  expect(formatSavedAt({ created_at, saved_at_utc: null }))
    .toBe("2026-11-09 22:44:26 (timezone unknown)");
  expect(formatSavedAt({ created_at: null })).toBe("—");
});

it.each([
  "2026-02-29T12:00:00Z", "2026-12-01T24:00:00Z", "2026-12-21T11:00:00",
  "2026-12-21", "0000-01-01T00:00:00Z", "not a timestamp", "",
])("never presents an invalid or ambiguous save time as confirmed UTC (%j)", saved_at_utc => {
  expect(formatSavedAt({ saved_at_utc, created_at: "2026-12-21T18:35:10" })).toBe("Save time unverified");
});

it.each(["2024-02-29T00:01:02.123456Z", "2024-02-29T00:01:02+00:00"])(
  "shows a confirmed leap day consistently to the second (%s)", saved_at_utc => {
    expect(formatSavedAt({ saved_at_utc, created_at: null })).toMatch(/29 Feb 2024.*00:01:02 UTC$/);
  },
);
