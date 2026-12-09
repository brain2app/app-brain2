// #60: the native Options menu lists every Settings section, in the Settings navigation order.
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { ABOUT_SECTION, settingsNav } from "../src/components/settingsSections";

const require = createRequire(import.meta.url);
const { OPTIONS_GROUPS, optionsSubmenu } = require("./optionsMenu.cjs");

describe("native Options menu", () => {
  it("has the same groups, sections, order and labels as the Settings navigation", () => {
    const nav = settingsNav().map((g) => g.sections.map((s) => [s.id, `${s.label}…`]));
    expect(OPTIONS_GROUPS).toEqual(nav);
  });

  it("opens Settings at the clicked section, with About last", () => {
    const open = vi.fn();
    const items = optionsSubmenu(open);
    const named = items.filter((i) => i.label);
    named.forEach((i) => i.click());
    const ids = settingsNav().flatMap((g) => g.sections.map((s) => s.id));
    expect(open.mock.calls.map((c) => c[0])).toEqual(["general", ...ids, ABOUT_SECTION.id]);
    expect(named.at(-1).label).toBe("About BRAIN2");
    expect(items.filter((i) => i.type === "separator")).toHaveLength(3);
  });
});
