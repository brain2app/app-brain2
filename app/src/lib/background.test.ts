import { describe, expect, it } from "vitest";
import { backgroundDescription, closeBehaviour } from "./backgroundText";
import { DEFAULT_SETTINGS } from "./types";

describe("background mode setting", () => {
  it("is off by default, so closing behaves as before", () => {
    expect(DEFAULT_SETTINGS.backgroundWorkflows).toBe(false);
  });

  it("describes the menu bar on macOS and the tray elsewhere", () => {
    expect(backgroundDescription("darwin", true)).toMatch(/menu bar/);
    expect(backgroundDescription("darwin", true)).toMatch(/⌘Q/);
    expect(backgroundDescription("win32", true)).toMatch(/system tray/);
    expect(backgroundDescription("linux", true)).toMatch(/system tray/);
    expect(backgroundDescription("linux", false)).toMatch(/server/);
  });

  it("describes each OS's normal close when off", () => {
    expect(closeBehaviour("darwin", false)).toMatch(/^Off:.*Dock/);
    expect(closeBehaviour("win32", false)).toMatch(/^Off:.*quits/);
    expect(closeBehaviour("linux", false)).toMatch(/quits/);
  });

  it("states where BRAIN2 goes when on", () => {
    expect(closeBehaviour("darwin", true)).toMatch(/^On:.*menu bar/);
    expect(closeBehaviour("win32", true)).toMatch(/^On:.*system tray/);
    expect(closeBehaviour("linux", true, true)).toMatch(/^On:.*system tray/);
  });

  it("explains the minimise fallback on a Linux desktop without a tray", () => {
    expect(closeBehaviour("linux", true, false)).toMatch(/^On:.*no system tray.*minimizes/);
    expect(closeBehaviour("linux", false, false)).toMatch(/^Off:.*quits/);
    expect(closeBehaviour("darwin", true, false)).toMatch(/menu bar/); // macOS always has the menu bar
    expect(backgroundDescription("linux", true, false)).not.toMatch(/tray/);
    expect(backgroundDescription("linux", true, false)).toMatch(/File menu/);
    expect(backgroundDescription("win32", true, true)).toMatch(/tray icon/);
  });

  it("points browser users to the desktop app", () => {
    expect(backgroundDescription("MacIntel", false)).toMatch(/desktop app/);
  });
});
