import { describe, expect, it } from "vitest";
import {
  ABOUT_SECTION, REPO_URL, SETTINGS_GROUPS, SETTINGS_SECTIONS, SITE_URL, resolveSettingsSection, settingsLabel, settingsNav,
} from "./settingsSections";
import { MODULES } from "./modules";

// Every source file of the renderer and the Electron shell, as text (tests excluded).
const SOURCES = Object.entries(
  import.meta.glob(["/src/**/*.{ts,tsx}", "/electron/**/*.{cjs,js}", "!/src/**/*.test.*"], { query: "?raw", import: "default", eager: true }),
) as [string, string][];

describe("settings navigation", () => {
  it("matches the spec: groups, order, labels and icons", () => {
    expect(settingsNav().map((g) => [g.label, g.sections.map((s) => `${s.id}|${s.label}|${s.icon}`)])).toEqual([
      ["System settings", [
        "files|Files & Links|link",
        "sync|Sync & Backup|cloud_sync",
        "connectors|Account connectors|hub",
        "vaults|Vaults|inventory_2",
        "repos|Repos|account_tree",
        "queues|Queues|forum",
        "calendars|Calendars|calendar_month",
        "boards|Boards|view_kanban",
        "echoes|Echoes|graphic_eq",
        "workflow|Workflow|conversion_path",
        "clocks|Clocks|schedule",
      ]],
      ["Visuals", ["general|Appearance|palette", "terminal|Terminal|terminal", "editor|Editor|edit_note"]],
    ]);
    expect(ABOUT_SECTION).toEqual({ id: "about", label: "About BRAIN2", icon: "info" });
  });

  it("module sections use the same icon as the module in the sidebar", () => {
    const pairs: [string, (typeof MODULES)[number]["id"]][] = [
      ["vaults", "vaults"], ["repos", "repos"], ["queues", "messages"], ["calendars", "calendars"],
      ["boards", "boards"], ["echoes", "echoes"], ["workflow", "workflows"],
    ];
    for (const [section, mod] of pairs) {
      expect(SETTINGS_SECTIONS.find((s) => s.id === section)!.icon, section).toBe(MODULES.find((m) => m.id === mod)!.icon);
    }
    // No two Settings sections share an icon.
    const icons = [...SETTINGS_SECTIONS, ABOUT_SECTION].map((s) => s.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("group order is explicit, not derived from section order", () => {
    expect(SETTINGS_GROUPS.map((g) => g.id)).toEqual(["system", "visuals"]);
    // Reversing the sections must not change the group order.
    const reversed = [...SETTINGS_SECTIONS].reverse();
    const derived = SETTINGS_GROUPS.map((g) => reversed.filter((s) => s.group === g.id).length);
    expect(derived).toEqual([11, 3]);
  });

  it("keeps every deep link id and retires the prompt placeholders", () => {
    for (const id of ["general", "connectors", "sync", "vaults", "files", "terminal", "editor", "about", "queues"]) {
      expect(resolveSettingsSection(id)).toBe(id);
    }
    expect(resolveSettingsSection("system\x2dprompts")).toBe("general");
    expect(resolveSettingsSection("agent\x2dprompts")).toBe("general");
    expect(resolveSettingsSection(null)).toBe("general");
    expect(settingsLabel("sync")).toBe("Sync & Backup");
    expect(settingsLabel("about")).toBe("About BRAIN2");
  });

  it("About links to the repo and the site", () => {
    expect(REPO_URL).toBe("https://github.com/brain2app/app-brain2");
    expect(SITE_URL).toMatch(/^https:\/\//);
  });
});

describe("old settings labels are gone", () => {
  it("scans renderer and Electron sources", () => {
    expect(SOURCES.some(([p]) => p.endsWith("electron/main.cjs"))).toBe(true);
    expect(SOURCES.some(([p]) => p.endsWith("components/SettingsModal.tsx"))).toBe(true);
  });
  // Written with \x20 / \x2d so a plain grep for the old labels does not hit this test itself.
  const OLD = [/Sync\x20&(amp;)?\x20data/, /Vault\x20settings/, /Files\x20&(amp;)?\x20links/, /System\x20prompts/, /Agent\x20prompts/, /system\x2dprompts/, /agent\x2dprompts/];

  it.each(OLD.map((r) => [r.source, r] as const))("no %s in app/src or app/electron", (_name, re) => {
    expect(SOURCES.filter(([, text]) => re.test(text)).map(([p]) => p)).toEqual([]);
  });

  it("native Options menu uses the new names", () => {
    const menu = SOURCES.find(([p]) => p.endsWith("electron/optionsMenu.cjs"))![1];
    for (const label of ["Files & Links…", "Sync & Backup…", "Account connectors…", "Vaults…", "Clocks…"]) {
      expect(menu).toContain(`"${label}"`);
    }
    expect(menu).toContain('label: "About BRAIN2"');
  });
});
