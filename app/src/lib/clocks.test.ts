import { describe, expect, it } from "vitest";
import { cityName, clockTime, filterTimezones, isKnownTimezone, relativeOffset } from "./clocks";

const TZS = [
  { tz: "America/Sao_Paulo", offset: "UTC-03:00", offset_minutes: -180 },
  { tz: "Asia/Tokyo", offset: "UTC+09:00", offset_minutes: 540 },
  { tz: "Europe/Paris", offset: "UTC+01:00", offset_minutes: 60 },
];

describe("clocks", () => {
  it("shows the time on a user clock's timezone", () => {
    const at = new Date("2026-06-01T00:30:15Z");
    expect(clockTime({ tz: "Asia/Tokyo", builtin: false }, at)).toBe("09:30:15");
    expect(clockTime({ tz: "America/Sao_Paulo", builtin: false }, at, false)).toBe("21:30");
  });

  it("falls back to the computer's time for the OS clock or unknown zones", () => {
    const at = new Date("2026-06-01T00:30:15Z");
    const local = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
    expect(clockTime({ tz: "CET", builtin: true }, at, false)).toBe(local);
    expect(clockTime({ tz: "Mars/Olympus", builtin: false }, at, false)).toBe(local);
    expect(isKnownTimezone("Mars/Olympus")).toBe(false);
    expect(isKnownTimezone("Asia/Tokyo")).toBe(true);
  });

  it("names a clock after its city", () => {
    expect(cityName("Asia/Tokyo")).toBe("Tokyo");
    expect(cityName("America/Argentina/Buenos_Aires")).toBe("Buenos Aires");
    expect(cityName("UTC")).toBe("UTC");
  });

  it("describes the offset from the OS clock", () => {
    expect(relativeOffset(540, 0)).toBe("+9 h");
    expect(relativeOffset(-210, 0)).toBe("−3 h 30 min");
    expect(relativeOffset(60, 60)).toBe("same time");
    expect(relativeOffset(90, 60)).toBe("+30 min");
  });

  it("searches timezones by words and offset", () => {
    expect(filterTimezones(TZS, "").length).toBe(3);
    expect(filterTimezones(TZS, "tokyo").map((t) => t.tz)).toEqual(["Asia/Tokyo"]);
    expect(filterTimezones(TZS, "sao paulo").map((t) => t.tz)).toEqual(["America/Sao_Paulo"]);
    expect(filterTimezones(TZS, "+09").map((t) => t.tz)).toEqual(["Asia/Tokyo"]);
    expect(filterTimezones(TZS, "europe paris").map((t) => t.tz)).toEqual(["Europe/Paris"]);
    expect(filterTimezones(TZS, "nowhere")).toEqual([]);
  });
});
