import { describe, expect, it } from "vitest";
import { SKIN_DEFS } from "./skins";
import { documentTheme } from "./theme";
import { DEFAULT_SETTINGS, type Settings } from "./types";

const dracula = SKIN_DEFS.find((d) => d.id === "dracula")!;

describe("documentTheme (PDF export)", () => {
  it("uses a built-in skin's colors for the chosen scheme", () => {
    const t = documentTheme(DEFAULT_SETTINGS, "dracula", true);
    expect(t.attrs).toEqual({ "data-skin": "dracula", "data-custom-theme": "", "data-theme": "dark" });
    expect(t.bg).toBe(dracula.dark.bg1);
    expect(documentTheme(DEFAULT_SETTINGS, "dracula", false).bg).toBe(dracula.light.bg1);
  });

  it("applies a custom theme's own colors on top of its base skin", () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      customThemes: [{ id: "t1", name: "Mine", base: "minimal", light: { "bg-primary": "#fff8e7" }, dark: { "bg-primary": "#10241c", "h1-color": "#ffb347" }, fonts: {} }],
    };
    const t = documentTheme(s, "custom:t1", true);
    expect(t.attrs["data-skin"]).toBe("minimal");
    expect(t.attrs["data-custom-theme"]).toBe("t1");
    expect(t.bg).toBe("#10241c");
    expect(t.vars["--h1-color"]).toBe("#ffb347");
    expect(documentTheme(s, "custom:t1", false).bg).toBe("#fff8e7");
  });

  it("keeps the user's accent color", () => {
    const t = documentTheme({ ...DEFAULT_SETTINGS, accentColor: "#ff0000" }, "solar", false);
    expect(t.vars["--accent"]).toBe("rgb(255, 0, 0)");
  });
});
