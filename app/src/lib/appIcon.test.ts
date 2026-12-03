import { describe, expect, it } from "vitest";
import { iconSvg, luminance } from "./appIcon";

describe("app icon", () => {
  it("paints the background with the accent and keeps the b readable", () => {
    const dark = iconSvg([79, 143, 247]);
    expect(dark).toContain('fill="#4f8ff7"');
    expect(dark).toContain('stroke="#ffffff"');
    const light = iconSvg([250, 230, 120]);
    expect(light).toContain('stroke="#111111"');
  });
  it("measures luminance", () => {
    expect(luminance([255, 255, 255])).toBeCloseTo(1);
    expect(luminance([0, 0, 0])).toBe(0);
  });
});
