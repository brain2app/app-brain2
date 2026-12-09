// W4-45 wording review: display labels follow one style (sentence case, BRAIN2 / Git / Markdown spelled as names)
// while the stored ids behind them stay the same.
import { describe, expect, it } from "vitest";
import { ABOUT_SECTION, SETTINGS_SECTIONS } from "./components/settingsSections";
import { SKIN_DEFS } from "./lib/skins";
import { CATALOG } from "./workflows/catalog";

/** Every app source file (tests excluded) and the Electron main process, as text. */
const SOURCES = import.meta.glob(["/src/**/*.{ts,tsx}", "/electron/**/*.{cjs,js}", "!/src/**/*.test.*"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

/** A source with its comments blanked out, so only code and strings are checked. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("wording", () => {
  it("names the product BRAIN2 in labels", () => {
    expect(ABOUT_SECTION).toMatchObject({ id: "about", label: "About BRAIN2" });
    expect(SOURCES["/electron/optionsMenu.cjs"]).toContain('"About BRAIN2"');
  });

  it("keeps the skin ids and spells every skin name as a name", () => {
    expect(SKIN_DEFS.map((s) => s.id)).toEqual(["minimal", "former", "solar", "gruver", "typer", "catppuccin", "dracula"]);
    for (const s of SKIN_DEFS) expect(s.name).toMatch(/^The [A-Z][a-z]+$/);
    expect(SKIN_DEFS.find((s) => s.id === "catppuccin")!.name).toBe("The Catppuccin");
  });

  it("uses sentence case for workflow node labels, with the node types unchanged", () => {
    const schedule = CATALOG.find((k) => k.type === "trigger.schedule")!;
    expect(schedule.label).toBe("On schedule");
    for (const k of CATALOG) {
      // Only the first word is capitalised (acronyms such as CRON are fine).
      const rest = k.label.split(" ").slice(1).filter((w) => /^[A-Z][a-z]/.test(w));
      expect(rest, `${k.type}: ${k.label}`).toEqual([]);
      expect(k.hint.length, k.type).toBeGreaterThan(0);
    }
  });

  it("keeps the settings section ids stable", () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toContain("sync");
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toContain("files");
  });

  it("has none of the reviewed misspellings or wordings left in the app", () => {
    const banned = [
      /About Brain2/,
      /catpuccin/i,
      /Sync (vault )?with git\b/,
      /\ba next wave\b/,
      /signing in in\b/,
      /"Checkout( |")/,
      /\bmodel id\b/,
      /Runs every N moments/,
      /\bnot a git repo/,
      /isn't a git repo/,
      /Write in markdown/,
      /as markdown"/,
      /Sync cancelled/,
      // Merged-track review: US spelling, "the Monitor" as a name, "in" a vault / note.
      /\bany more\b/,
      /\bbehaviour\b/,
      /Go to monitor/,
      /In the monitor\b/,
      /Replace this node by\b/,
      /of a vault"/,
    ];
    const hits: string[] = [];
    expect(Object.keys(SOURCES).length).toBeGreaterThan(50);
    for (const [p, raw] of Object.entries(SOURCES)) {
      const text = code(raw);
      for (const re of banned) if (re.test(text)) hits.push(`${p}: ${re}`);
    }
    expect(hits).toEqual([]);
  });
});
